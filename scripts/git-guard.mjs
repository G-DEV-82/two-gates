#!/usr/bin/env node
// git-guard: the hook behind gate 2. It runs before every Bash and Monitor
// command (PreToolUse) and answers one of three things:
//
//   nothing  the command does not touch git, or it is on the allowlist
//   ask      it is `git commit`, `push`, `pull` or `merge`, written plainly and alone
//   deny     it touches git in any other way
//
// WHY IT DENIES BY DEFAULT
// The first version was a denylist: it knew the bad flags and blocked those. An
// adversarial review got past it nine times, with real commits and pushes:
// `git "commit"`, `eval "git commit"`, `echo "git commit" | bash`,
// `git update-ref HEAD $(git commit-tree ...)`, `git send-pack`, and so on.
// A denylist covers what somebody thought of. So the logic is inverted: every
// use of git is denied unless it is recognised as harmless.
//
// WHY EXIT 2
// It is the exit code that always blocks. Exit 1 is a non-blocking error, and
// the command would run. No error path in this file ends with exit 0.
//
// WHAT IT DOES NOT DO
// It protects against carelessness, not against an adversary with a shell.
// Whoever controls the text of a command controls the ways to hide it. See
// "Limits" in the README.
//
// For a commit it also says whether what enters is the diff that `gate-diff`
// recorded. See `changes.mjs`. What a pull or a merge brings in is not compared.
//
// No dependencies, no network. It writes one note, `.git/two-gates/asked.json`,
// for `after-commit.mjs`.

import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { describe, loadDiff, MERGE, openRepo, save, staged, why } from './changes.mjs'

let projectRoot

// --- Vocabulary --------------------------------------------------------------

// Subcommands that never create a commit, move a branch or write to a remote,
// whatever their arguments are.
const READ_ONLY = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'cat-file', 'check-ignore', 'check-attr', 'blame', 'describe', 'shortlog',
  'merge-base', 'show-ref', 'for-each-ref', 'name-rev', 'whatchanged', 'var',
  'diff-tree', 'diff-index', 'diff-files', 'range-diff', 'cherry',
  'count-objects', 'verify-commit', 'help', 'version',
  // Changes files in the working tree, never history.
  'restore',
])

// Git accepts any unambiguous abbreviation of a long option: `--no-verif` is
// `--no-verify`, `--del` is `--delete`. So a forbidden option is matched by
// prefix, and also in the `--option=value` form.
function isLong(arg, name) {
  if (!arg.startsWith('--') || arg.length < 3) return false
  return name.startsWith(arg.split('=')[0])
}
const OUTPUT_IN_TEXT = /--ou(t(p(ut?)?)?)?(?![A-Za-z-])/
const hasLong = (args, names, except = []) =>
  args.some((a) => !except.includes(a) && names.some((n) => isLong(a, n)))
// A letter anywhere in a group of short options: `-qB` contains `-B`.
const hasShort = (args, letters) => args.some((a) => new RegExp(`^-[A-Za-z0-9]*[${letters}]`).test(a))
const firstWord = (args) => args.find((a) => !a.startsWith('-'))
const options = (args) => args.filter((a) => a.startsWith('-'))

// A remote can be written as `<transport>::<address>`, and git then runs the
// program `git-remote-<transport>`: `ext::` runs any command. So an address is
// allowed only with a transport from this list, or without one.
const KNOWN_URL = /^(https?|ssh|git|file):\/\//i
const runsTransport = (arg) => /^[^/\s]+::/.test(arg) || (/^[a-z0-9+.-]+:\/\//i.test(arg) && !KNOWN_URL.test(arg))
const TALKS_TO_REMOTE = new Set(['fetch', 'ls-remote', 'remote', 'push'])

// Subcommands allowed only in some forms. `ok` reads the arguments, `forms`
// completes the sentence "is allowed only as ...".
const CONDITIONAL = {
  add: {
    ok: (a) => !hasLong(a, ['--edit']) && !hasShort(a, 'e'),
    forms: 'anything except `-e`/`--edit`, which starts an editor',
  },
  apply: {
    // Closed form. "--check is present" is not enough: `--check --apply` applies
    // the patch.
    ok: (a) => a.includes('--check') && a.every((x) => ['--check', '-v', '--verbose'].includes(x) || !x.startsWith('-')),
    forms: '`git apply --check <paths>`, which reads and writes nothing',
  },
  branch: {
    // Deleting a branch and creating it again elsewhere is the same as moving
    // it, so `-d` is denied like `-D`.
    // Changing the upstream changes where a bare `git push` goes.
    ok: (a) => !hasLong(a, ['--force', '--move', '--delete', '--set-upstream-to', '--unset-upstream', '--edit-description']) && !hasShort(a, 'fdDmMCu'),
    forms: 'listing, or creating a new branch. Forcing, renaming, deleting and changing the upstream are denied',
  },
  checkout: {
    ok: (a) => !hasShort(a, 'B'),
    forms: 'anything except `-B`, which overwrites an existing branch',
  },
  config: {
    ok: (a) => {
      const read = ['--get', '--get-all', '--get-regexp', '--list', '-l']
      const extra = ['--show-origin', '--show-scope', '--global', '--local', '--system', '--name-only', '--null', '-z', '--bool', '--int']
      if (a.length === 1 && /^[A-Za-z].*\./.test(a[0])) return true // `git config user.name` reads
      // After the name of the key, git takes an option as the value to write.
      const key = a.findIndex((x) => !x.startsWith('-'))
      return a.slice(0, key === -1 ? a.length : key).some((x) => read.includes(x)) && options(a).every((x) => read.includes(x) || extra.includes(x))
    },
    forms: '`--get` and `--list`, before the name of the key. Writing can add an alias or switch the git hooks off',
  },
  fetch: {
    // A refspec `src:dst` writes the ref `dst`, which can be a local branch.
    ok: (a) => !hasLong(a, ['--update-head-ok', '--force', '--prune-tags', '--refmap', '--stdin', '--upload-pack', '--exec', '--set-upstream'], ['--prune']) &&
      !hasShort(a, 'ufP') &&
      !a.some((x) => !x.startsWith('-') && (x.startsWith('+') || (x.includes(':') && !KNOWN_URL.test(x)))),
    forms: '`fetch [remote] [branch]` with `--all`, `--prune`, `--tags`. Refspecs with `:` or `+` can overwrite a branch, `--set-upstream` changes where a push goes, and `--upload-pack` runs a program',
  },
  grep: {
    ok: (a) => !hasLong(a, ['--open-files-in-pager']) && !hasShort(a, 'O'),
    forms: 'anything except `-O`/`--open-files-in-pager`, which runs a program',
  },
  'ls-remote': {
    ok: (a) => !hasLong(a, ['--upload-pack', '--exec']),
    forms: 'anything except `--upload-pack`/`--exec`, which run a program',
  },
  reflog: {
    ok: (a) => !['expire', 'delete', 'drop'].includes(firstWord(a)),
    forms: 'reading. `expire` and `delete` destroy the way back to a lost commit',
  },
  remote: {
    ok: (a) => [undefined, 'show', 'get-url'].includes(firstWord(a)),
    forms: '`-v`, `show`, `get-url`. Adding or changing a remote changes where a push goes',
  },
  stash: {
    ok: (a) => [undefined, 'list', 'show', 'push', 'pop', 'apply'].includes(firstWord(a)),
    forms: '`list`, `show`, `push`, `pop`, `apply`',
  },
  switch: {
    ok: (a) => !hasLong(a, ['--force-create'], ['--force']) && !hasShort(a, 'C'),
    forms: 'anything except `-C`/`--force-create`, which overwrite an existing branch',
  },
  'symbolic-ref': {
    // After `--` every word is an argument, also `-x`.
    ok: (a) => {
      const end = a.includes('--') ? a.indexOf('--') : a.length
      const names = a.filter((x, i) => i > end || !x.startsWith('-'))
      return names.length <= 1 && !hasLong(a, ['--delete']) && !hasShort(a, 'd')
    },
    forms: 'reading. With two arguments it rewrites a ref',
  },
  tag: {
    ok: (a) => options(a).every((x) => /^(-l|--list|-i|-n\d*|--(sort|format|contains|no-contains|merged|no-merged|points-at)(=.*)?)$/.test(x)) &&
      (a.every((x) => x.startsWith('-')) || a.some((x) => /^(-l|--list|--(contains|no-contains|merged|no-merged|points-at)(=.*)?)$/.test(x))),
    forms: 'listing (`-l`). `git tag <name>` writes a ref',
  },
  worktree: {
    ok: (a) => firstWord(a) !== 'add' || !hasShort(a, 'B'),
    forms: 'anything except `add -B`, which overwrites an existing branch',
  },
}

// Of the allowed subcommands, the ones that change something: files, the index,
// or a ref. `git branch <name>` creates a branch, without a name it lists them.
const changes = (name, a) => ['add', 'checkout', 'fetch', 'restore', 'switch'].includes(name) ||
  (name === 'branch' && firstWord(a) !== undefined) ||
  (name === 'stash' && !['list', 'show'].includes(firstWord(a))) || (name === 'worktree' && firstWord(a) !== 'list')

// Options before the subcommand. A closed list: `-c` injects configuration (one
// alias is enough to build a commit), `--git-dir` and `--work-tree` move git to
// another repository, `-p` starts a pager. `-C <path>` is checked on its own.
const GLOBAL_ALLOWED = new Set([
  '--no-pager', '-P', '--no-optional-locks', '--no-replace-objects', '--literal-pathspecs',
  '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--version', '-v', '--help', '-h',
])

// Commands that run the command written after them. They are skipped to find it.
const WRAPPERS = new Set([
  'timeout', 'time', 'nice', 'ionice', 'nohup', 'stdbuf', 'command', 'builtin', 'noglob',
  'env', 'sudo', 'doas', 'setsid', 'exec', 'coproc',
])
// Their options that take a value: the letters, then the long ones. `-iu deploy`
// takes one, and in `-udeploy` it is in the same word.
const WRAPPER_VALUES = {
  env: ['uC', '--unset', '--chdir'],
  sudo: [
    'ugCpDRrTtUh', '--user', '--group', '--close-from', '--prompt', '--chdir', '--chroot', '--role',
    '--command-timeout', '--type', '--other-user', '--host',
  ],
  doas: ['uC'],
  timeout: ['sk', '--signal', '--kill-after'],
  nice: ['n', '--adjustment'],
  ionice: ['cnp'],
  stdbuf: ['ioe'],
  exec: ['a'],
}
function takesValue(wrapper, option) {
  const [letters, ...long] = WRAPPER_VALUES[wrapper] ?? ['-']
  return long.includes(option) || new RegExp(`^-[^-${letters}]*[${letters}]$`).test(option)
}
// With these and no command, sudo starts a shell that reads standard input.
const SUDO_SHELL = /^-[^-ugCpDRrTtUh]*[is]|^--(login|shell)$/
// Shell keywords. The command after `then`, `do` or `!` is a command like any
// other: `if true; then git commit --no-verify; fi` must not pass.
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!'])
const LOOPS = new Set(['if', 'while', 'until', 'for', 'case', 'select'])
const LOOP_ENDS = new Set(['done', 'fi', 'esac'])
// What the shell takes before a `case`: `time -p case`, `coproc NAME case`.
const NAMED = new Set(['coproc', 'function'])
const BEFORE_CASE = new Set([...KEYWORDS, ...NAMED, 'time', '-p', '--'])
function opens(keyword, words) {
  const at = words.findIndex((w) => w.text === keyword)
  return at !== -1 && words.slice(0, at).every((w, i) => BEFORE_CASE.has(w.text) || NAMED.has(words[i - 1]?.text))
}

// Commands that run text. If the text names git, it is denied, even when it is
// harmless: a command built at run time cannot be read in advance.
const EVALUATORS = new Set(['eval', 'source', '.', 'xargs', 'trap', 'alias'])
// These do it only with `-C`: `mapfile -t files < <(git ls-files)` just reads.
const CALLBACKS = new Set(['mapfile', 'readarray', 'compgen'])
// What `xargs` can start, besides `TEXT_ONLY`: linters and formatters, which read
// the files they are given and do not run their arguments. Only the bare name
// counts: `./eslint` can be anything. Left out on purpose: pylint (`--init-hook`
// is code) and actionlint (`-shellcheck` names a program).
const LINTERS = new Set([
  'eslint', 'prettier', 'biome', 'stylelint', 'oxlint', 'markdownlint', 'ruff', 'black', 'isort', 'flake8',
  'gofmt', 'rustfmt', 'clang-format', 'shellcheck', 'shfmt',
])
// prettier (`--plugin`) and stylelint (`--custom-formatter`) import this address,
// and the code is inside it.
const DATA_ADDRESS = /\bdata:/i
// The options of xargs that are read to find the program. A closed list: in
// `xargs -I eslint eslint` the first `eslint` is a value, and xargs replaces the
// second. `{}` and `%` are in the name of no linter.
const XARGS_OPTION = /^(-[0rtx]+|-[0rtx]*[nPLs]\d+|-I(\{\}|%)|-d\\?[^]|--(null|no-run-if-empty|verbose|exit)|--max-(args|procs|lines|chars)=\d+)$/
const XARGS_OPTION_WITH_VALUE = [[/^-[0rtx]*[nPLs]$/, /^\d+$/], [/^-I$/, /^(\{\}|%)$/], [/^-d$/, /^\\?[^]$/]]
// Shells and interpreters, with the language they read. A version at the end of
// the name does not change it: `python3.12`, `php8.3`.
const LANGUAGES = new Map([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'].map((name) => [name, 'shell']),
  ...['node', 'nodejs', 'tsx', 'ts-node'].map((name) => [name, 'node']),
  ...['fish', 'deno', 'bun', 'python', 'perl', 'ruby', 'php'].map((name) => [name, name]),
])
const languageOf = (word) => LANGUAGES.get(/^([a-z-]+)[\d.]*$/.exec(baseName(word))?.[1])
// Options that run the text after them as code. The same letter changes meaning:
// `-E` is code for perl but not for python3 or bash, `-r` is code for php and a
// library for ruby and node. A letter counts anywhere in a group, up to one that
// takes the rest of the word as its value (`-Mstrict`).
const JS_CODE = /^-[a-z]*[ep]|^--(eval|print)(=|$)/
const CODE_OPTION = {
  shell: /^-[A-Za-z]*c/,
  fish: /^-[A-Za-z]*[cC]|^--(c|init-c)/,
  node: JS_CODE, bun: JS_CODE, deno: /^--eval(=|$)/,
  python: /^-[^WXm-]*c/,
  perl: /^-[^MmIx-]*[eE]/,
  ruby: /^-[^rIEKTWxCF-]*e/,
  php: /^-[^dcfFztS-]*[rRBE]|^--(run|process-(begin|code|end))(=|$)/,
}
const CODE_SUBCOMMAND = { deno: 'eval', bun: 'exec' }
// The same for a program that is not in these lists: `npx -c` runs shell text,
// `npx tsx -e` runs code. The value can be in the same word.
const SHELL_FLAG = /^-[A-Za-z]*c$|^--(command|call)$/
const CODE_FLAG = /^-[A-Za-z]*[ep]$|^--(eval|print)$/
const GLUED_FLAG = /^(--(?:command|call|eval|print))=([^]*)$/
const SCRIPT_FILE = /\.(sh|bash|zsh|mjs|cjs|js|mts|cts|ts|tsx|py|pl|rb|php)$/
// A file name that is standard input, or another open descriptor.
const STDIN_FILE = /^\/(dev\/(stdin|fd\/\d+)|proc\/[^/]+\/fd\/\d+)$/
// Options followed by a value that is not the program: `node -r ./setup.js` still
// reads its code from standard input. For a shell, `-r` takes no file.
const JS_VALUE = /^(-r|-C|--(require|import|preload|title|conditions|env-file|(experimental-)?loader))$/
const VALUE_OPTION = {
  shell: /^--(rcfile|init-file)$/, node: JS_VALUE, bun: JS_VALUE, deno: JS_VALUE,
  python: /^-\w*[WX]$/, perl: /^-\w*I$/, ruby: /^-\w*[rIC]$/, php: /^-[cdz]$/,
}
// Ways to start an interpreter that run neither text nor standard input, so that
// `node --test && git status` passes. `bash -n` and `node --check` only read.
const RUNS_NO_TEXT = {
  shell: ['-n'],
  node: ['--test', '--run', '--check', '-c'],
  bun: ['run', 'test', 'install', 'add', 'build'],
  deno: ['run', 'task', 'test', 'check', 'lint', 'fmt'],
  python: ['-m'],
}
// Python modules that run standard input, or an argument, as code.
const MODULE_RUNS_CODE = /^(code|asyncio|pdb|timeit)$/
// Python modules, besides `LINTERS`, for which `git` is just a word: `-k git` of
// pytest is a filter. Any other module can run the words after it, as `dotenv run`
// does, so they are judged.
const TEXT_MODULES = new Set(['pytest', 'unittest', 'pip', 'venv', 'http.server', 'mypy', 'pygments'])
// The exception for a folder called git (see `writtenCode`). For a shell the
// options before the code are a closed list: `bash -norc` and `bash -s x -c ls`
// read standard input.
const SHELL_CODE_ALONE = /^-[eiluvx]*c$/
const SHELL_OPTION = /^-[eiluvx]+$/
// Signs that code in another language starts a program. With one of them
// `git/push` can become `git push`, so the folder is not believed.
const PYTHON_STARTS = /process|\bsystem\b|popen|spawn|exec|eval|\bpty\b/i
const JS_STARTS = /child_process|spawn|\beval\b|\bDeno\b|\bBun\b|["'`]bun["'`:]/
const OTHER_STARTS = /process|proc_open|\bsystem\b|popen|spawn|exec|eval|\bpty\b|passthru|\bopen|\bqx\b|%x|`/i
const STARTS_PROGRAM = {
  node: JS_STARTS, bun: JS_STARTS, deno: JS_STARTS, python: PYTHON_STARTS,
  perl: OTHER_STARTS, ruby: OTHER_STARTS, php: OTHER_STARTS,
}
// The language of awk has its own ways to run a command: `system(...)`, and a
// pipe to or from a string, after `print` or before `getline`.
const AWK = new Set(['awk', 'gawk', 'mawk', 'nawk'])
const AWK_RUNS_COMMAND = /\bsystem\s*\(|\|&?\s*("|getline\b)|"\s*\|/
// A `|` inside a string is only text. Strings are emptied before the search,
// unless a regular expression or a comment could hide a quote.
function awkRunsCommand(program) {
  const code = /[/#]/.test(program) ? program : program.replace(/"(\\.|[^"\\])*"/g, '""')
  return AWK_RUNS_COMMAND.test(code) || code.split(/[\n;}]/).some((part) => {
    const print = part.search(/\bprintf?\b/)
    return print !== -1 && part.includes('|', print)
  })
}
// Commands whose arguments are themselves a command line. The arguments are
// read again as a new source. Without them, most of these read the command from
// standard input.
const LAUNCHERS = new Set(['crontab', 'ssh', 'watch', 'parallel', 'flock', 'su', 'script', 'tmux', 'screen', 'at', 'batch'])
// These open a shell too, or are one. What they read on standard input counts in the
// same way. Their arguments are judged like those of an unknown program.
const OPENS_SHELL = new Set(['runuser', 'newgrp', 'sg', 'unshare', 'nsenter', 'chroot', 'setarch', 'fakeroot', 'rbash', 'csh', 'tcsh', 'mksh'])

// Commands for which `git` is just a word in the arguments: `grep git README`.
// With any other command, `git` after the first word is read as a git command:
// this is what catches `find . -exec git push`.
const TEXT_ONLY = new Set([
  'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'head', 'tail', 'less', 'wc', 'sort', 'uniq', 'cut', 'tr',
  'sed', 'jq', 'diff', 'cmp', 'ls', 'stat', 'file', 'cd', 'pushd', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'ln', 'chmod',
  'which', 'whereis', 'type', 'man', 'apt', 'apt-get', 'brew', 'dnf', 'yum', 'pacman', 'apk',
  'dirname', 'basename', 'gh', 'curl', 'test', '[', '[[', 'for', 'select', 'case', 'export', 'declare', 'local', 'readonly', 'set',
])

// Environment variables that git obeys and that can make it run a program or
// look for its configuration elsewhere.
const GIT_ENVIRONMENT = /^(GIT_[A-Z0-9_]*|PAGER|EDITOR|VISUAL|BROWSER|MANPAGER|LESSOPEN|SSH_ASKPASS)$/

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
// The word `git` in a text: alone, after an escape (`"x\ngit push"`), as a default
// value (`${x:-git}`), glued to an option (`env -Sgit push`), or as one of its
// programs with a dash (`git-push`, but not the file `git-guard.mjs`).
const NAMES_GIT = /((^|[^A-Za-z0-9_.-]|\\[nrt])(-[a-z]*S)?|\$\{\w+:?-)git([^A-Za-z0-9_-]|$)|(^|[^A-Za-z0-9_.-]|\\[nrt])(-[a-z]*S)?git-[a-z][a-z-]*(?![A-Za-z0-9_./-])/i
// In a path, `git/` followed by a name is a folder. Only the rule on interpreters
// asks this. What is left may still name the program: `/opt/git/bin/git push`.
const GIT_FOLDER = /(?<![A-Za-z0-9_.-])git\/(?=\.?[A-Za-z0-9_@])/gi
const namesProgram = (text) => NAMES_GIT.test(text.replace(GIT_FOLDER, 'folder/'))
const baseName = (word) => word.split('/').pop()
const isGit = (word) => /^git(\.exe)?$/i.test(baseName(word))
// `git-push` and `/usr/lib/git-core/git-push` are `git push`.
const dashed = (word) => /^git-([a-z][a-z-]*?)(\.exe)?$/i.exec(baseName(word))?.[1].toLowerCase()
// Further along in a command, `git-something` is usually a package or a script
// (`npm install git-cz`). There, only the programs that create commits, move
// refs or write to a remote count.
const DASHED_WRITERS = /^(commit|push|commit-tree|update-ref|send-pack|http-push|merge|rebase|cherry-pick|revert|am|fast-import|filter-branch|remote-\w+)$/

// What an unquoted word can contain without the shell rewriting it. `{--apply,}`
// becomes `--apply` and `-[f]` can become `-f` before git sees them. The only
// braces allowed are the ones git uses: `HEAD@{1}`, `stash@{0}`.
const LITERAL = /^[A-Za-z0-9_./:@^~=+%,#-]*$/
// A file pattern that starts with a plain character, such as `src/*.ts`, can
// only become file names, never an option.
const FILE_PATTERN = /^[A-Za-z0-9_./][A-Za-z0-9_./*?-]*$/
// A word that the shell can turn into the command `git`: `{git,push}`, `${x:-git}`.
const becomesGit = (w) => (w.expanded || shellRewrites(w.bare)) && /([{,]|\$\{\w+:?[-=+])(\S*\/)?git(\.exe)?([},]|$)/i.test(w.text)
const shellRewrites = (bare) => !LITERAL.test(bare.replace(/@\{[^{},]*\}/g, (m) => (m.includes('..') ? m : '@')))

// --- Scanner -----------------------------------------------------------------

class Unreadable extends Error {}

// A word remembers how it was written:
//   text      what the shell passes on, quotes removed
//   quoted    part of it was quoted or escaped
//   redirect  it is a redirection, not an argument
//   expanded  it contains `$(...)`, a backtick or a variable: the real value is
//             known only at run time
//   bare      its unquoted part, the only part the shell can rewrite
//   disguised an escape in `$'...'` hides what it says: `$'\x67it'` is `git`
const word = (text, more) => ({ text, quoted: false, redirect: false, expanded: false, bare: '', disguised: false, ...more })

// What ends a word for bash. A carriage return does not.
const WORD_ENDS = ' \t\n;&|<>()'

function closingQuote(src, from, quote) {
  const end = src.indexOf(quote, from)
  if (end === -1) throw new Unreadable(`a ${quote} is never closed`)
  return end
}

// Reads what starts at `i`, if it is an escape, a quote or an expansion; null if
// it is an ordinary character. `found` is the source of each command inside.
function readPiece(src, i, inQuotes = false) {
  const ch = src[i], next = src[i + 1] ?? ''
  if (ch === '\\') {
    if (next === '\n') return { text: '', found: [], end: i + 2 }
    // In double quotes a backslash stays, unless it is before one of these.
    return { text: inQuotes && !/[$`"\\]/.test(next) ? ch + next : next, found: [], end: i + 2, quoted: true }
  }
  // The process id: the braces in `$${x}` are ordinary characters.
  if (ch === '$' && next === '$') return { text: '$$', bare: '$$', found: [], end: i + 2, expanded: true }
  if (ch === '$' && next === '(') {
    const { inside, end, arithmetic, found } = readBalanced(src, i + 2)
    return { text: '', found: arithmetic ? found : [inside], end, expanded: true }
  }
  if (ch === '$' && next === '{') {
    // A `#` in it is not a comment. The text keeps the braces and loses the quotes.
    const { text, found, end } = readUntil('}', src, i + 2)
    if (end >= src.length) throw new Unreadable('a `${` is never closed')
    // Bash 5.3 runs `${ command; }`.
    if (/^[\s|]/.test(src[i + 2])) found.push(src.slice(i + 2, end))
    return { text: `\${${text}}`, bare: inQuotes ? '' : `\${${text}}`, found, end: end + 1, expanded: true }
  }
  if (ch === '`') {
    // The shell takes some backslashes away before it runs what is inside, so
    // both readings are judged.
    const end = closingQuote(src, i + 1, '`')
    const inside = src.slice(i + 1, end)
    if (inside.endsWith('\\')) throw new Unreadable('there are backticks inside backticks')
    return { text: '', found: [inside, inside.replace(inQuotes ? /\\([$\\"])/g : /\\([$\\])/g, '$1')], end: end + 1, expanded: true }
  }
  if (inQuotes) return null
  if (ch === '$' && next === "'") return readAnsiC(src, i + 2)
  if (ch === "'") {
    const end = closingQuote(src, i + 1, "'")
    return { text: src.slice(i + 1, end), found: [], end: end + 1, quoted: true }
  }
  if (ch !== '"') return null
  const whole = readUntil('"', src, i + 1, true)
  if (whole.end >= src.length) throw new Unreadable('a double quote is never closed')
  return { ...whole, end: whole.end + 1, quoted: true }
}

// Reads pieces and ordinary characters, up to one of the characters in `stops`.
function readUntil(stops, src, i, inQuotes = false) {
  const whole = { text: '', found: [], end: i, quoted: false, expanded: false }
  while (whole.end < src.length && !stops.includes(src[whole.end])) {
    const at = whole.end, piece = readPiece(src, at, inQuotes)
    // In `"${x:-'$(a)'}"` the shell runs what is between the single quotes.
    if (stops === '}' && src[at] === "'") whole.found.push(...expansions(piece.text))
    whole.found.push(...(piece?.found ?? []))
    whole.text += piece?.text ?? src[at]
    whole.quoted ||= Boolean(piece?.quoted)
    whole.expanded ||= src[at] === '$' || Boolean(piece?.expanded)
    whole.end = piece?.end ?? at + 1
  }
  return whole
}

// The commands inside `$(...)` and backticks in the body of a heredoc.
const expansions = (text) => readUntil('', text, 0, true).found

// Reads up to the parenthesis that closes a `$(`. `$((1 << 2))` is arithmetic, not
// a command: then `found` has the commands inside it. It looks like
// `$((a); (b))`, which is two commands.
function readBalanced(src, start) {
  const double = src[start] === '('
  const found = []
  let i = start, depth = 1, wordStart = true, firstClosed = 0, waiting = []
  while (i < src.length) {
    const ch = src[i]
    if (ch === '#' && wordStart) { while (i < src.length && src[i] !== '\n') i++; continue }
    const piece = readPiece(src, i)
    if (piece) {
      if (!src.startsWith('\\\n', i)) wordStart = false
      found.push(...piece.found); i = piece.end
      continue
    }
    if (src.startsWith('<<<', i)) { i += 3; wordStart = true; continue }
    if (!double && src.startsWith('<<', i)) {
      waiting.push(readDelimiter(src, i + 2)); i = waiting.at(-1).end
      continue
    }
    i++
    wordStart = WORD_ENDS.includes(ch)
    if (ch === '\n') { i = readBodies(src, i, waiting, true); waiting = [] }
    if (ch === '(') depth++
    if (ch === ')' && --depth === 1) firstClosed ||= i
    if (depth === 0) {
      const inside = src.slice(start, i - 1)
      return { inside, end: i, arithmetic: double && firstClosed === i - 1 && !NAMES_GIT.test(inside), found }
    }
  }
  throw new Unreadable('a `(` is never closed')
}

// Reads the word after `<<`. With a quote in it, the body is not expanded.
function readDelimiter(src, i) {
  const strip = src[i] === '-'
  const { text, quoted, end } = readUntil(WORD_ENDS, src, skipBlanks(src, strip ? i + 1 : i))
  if (!text) throw new Unreadable('a heredoc has no delimiter')
  return { delimiter: text, literal: quoted, strip, end, body: '' }
}

// Reads the bodies of the heredocs opened on the line before `i`, and returns
// where they end.
function readBodies(src, i, waiting, inSubstitution = false) {
  for (const heredoc of waiting) {
    const { delimiter, literal, strip } = heredoc
    for (;;) {
      if (i >= src.length) throw new Unreadable(`the heredoc \`${delimiter}\` is never closed`)
      let line = '', joined
      // Without quotes around the delimiter, a backslash joins two lines.
      do {
        const end = src.indexOf('\n', i) === -1 ? src.length : src.indexOf('\n', i)
        const part = src.slice(i, end)
        joined = !literal && end < src.length && /(?<!\\)(\\\\)*\\$/.test(part)
        line += joined ? part.slice(0, -1) : part
        i = end + 1
      } while (joined)
      if (strip) line = line.replace(/^\t+/, '')
      if (line === delimiter) break
      // Bash also closes `$(cat <<EOF` with `EOF)`.
      if (inSubstitution && line.startsWith(delimiter) && line.includes(')', delimiter.length)) {
        i -= 1 + line.length - delimiter.length
        break
      }
      heredoc.body += line + '\n'
    }
  }
  return i
}

// `$'...'` with its escapes decoded: `$'\x67it'` is `git`.
function readAnsiC(src, i) {
  const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' }
  let text = '', disguised = false
  while (i < src.length) {
    if (src[i] === "'") return { text, found: [], end: i + 1, quoted: true, disguised }
    if (src[i] !== '\\') { text += src[i++]; continue }
    const rest = src.slice(i + 1, i + 10)
    const code = /^x([0-9a-fA-F]{1,2})|^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})|^([0-7]{1,3})/.exec(rest)
    if (!/^[nt'"\\]/.test(rest)) disguised = true
    if (code) {
      const n = code[4] ? parseInt(code[4], 8) : parseInt(code[1] ?? code[2] ?? code[3], 16)
      if (n > 0x10ffff) throw new Unreadable('an escape in a $\'...\' string is out of range')
      text += String.fromCodePoint(n)
      i += 1 + code[0].length
    } else {
      text += simple[rest[0]] ?? rest[0] ?? ''
      i += 2
    }
  }
  throw new Unreadable("a $'...' string is never closed")
}

function skipBlanks(src, i) {
  while (src[i] === ' ' || src[i] === '\t') i++
  return i
}

// Splits a source into commands (separated by `;`, `&`, `|`, newlines and
// grouping) and collects the text inside `$(...)` and backticks.
function scan(src) {
  const commands = []
  const nested = []
  let words = []
  let current = null // the word that is being read
  let start = 0
  let waiting = [] // heredocs opened on this line
  let comment = false
  let test = false // between `[[` and `]]`
  let i = 0
  // Whether a command receives text from a pipe or from `<(...)`. A pipe feeds
  // one command, or everything inside a group or a loop.
  let piped = false, fed = false, wholeLoop = false, groupEnded = false, depth = 0, pipeDepth = 0
  const startPipe = () => {
    if (!wholeLoop && !(piped && depth > pipeDepth)) pipeDepth = depth
    piped = true
    groupEnded = false
  }

  const endWord = () => {
    if (current) words.push(current)
    // After `_` come the words of a launcher: `ssh host '[[ ... ]]'`.
    if (current?.bare === '[[') test ||= words[0].text === '_' || opens('[[', words)
    if (current?.bare === ']]') test = false
    current = null
  }
  // `f() {` and `function f {` define a function: the command keeps its name.
  const endCommand = (at, parentheses = false) => {
    endWord()
    if (words.length) {
      const command = { words, raw: src.slice(start, at).trim(), heredoc: '', input: '', fed: piped || fed }
      if (parentheses) command.defines = words.at(-1).text
      else if (opens('function', words)) command.defines = words[words.findIndex((w) => w.text === 'function') + 1]?.text
      commands.push(command)
      for (const heredoc of waiting) heredoc.owner ??= command
      if (piped && LOOPS.has(words[0].text)) wholeLoop = true
    }
    words = []
    start = at
    fed = false
  }
  // `;`, `&&`, `||`, `&` and a new line end what a pipe feeds.
  const endPipeline = (at) => {
    const before = commands.length
    endCommand(at)
    if ((commands.length > before || groupEnded) && !wholeLoop && depth <= pipeDepth) piped = false
    groupEnded = false
  }

  while (i < src.length) {
    const ch = src[i]

    if (src.startsWith('\\\n', i)) { i += 2; continue }

    // In `[[ $l =~ ^(#|$) ]]` these are characters of the pattern, or operators
    // of the test. After `<` a parenthesis still opens a command.
    const literal = test && current?.bare !== ']]' && '#()|&'.includes(ch) && !/[<>]/.test(src[i - 1])

    if (ch === '#' && !current && !literal) {
      comment = true
      while (i < src.length && src[i] !== '\n') i++
      continue
    }

    const piece = readPiece(src, i)
    if (piece) {
      current ??= word('')
      current.text += piece.text
      current.bare += piece.bare ?? ''
      for (const mark of ['quoted', 'expanded', 'disguised']) current[mark] ||= Boolean(piece[mark])
      nested.push(...piece.found)
      i = piece.end
      continue
    }

    // Redirections are cut off from the word before them (`--no-verify>/dev/null`)
    // and never become the command (`>/dev/null git commit`).
    if (ch === '>' || ch === '<') {
      if (current && /^\d+$/.test(current.text) && !current.quoted) current = null
      else endWord()
      if (/^<<(?!<)/.test(src.slice(i, i + 3))) {
        const heredoc = readDelimiter(src, i + 2)
        waiting.push(heredoc)
        words.push(word(heredoc.delimiter, { redirect: '<<' }))
        i = heredoc.end
        continue
      }
      const redirect = /^[<>&]+/.exec(src.slice(i, i + 9))[0]
      i = skipBlanks(src, i + redirect.length)
      const target = readUntil(WORD_ENDS, src, i)
      // No target means `<(` or `>(`: a new command follows, and the main loop
      // reads it.
      if (target.end > i) words.push(word(target.text, { redirect }))
      else if (ch === '<') fed = true
      else startPipe()
      nested.push(...target.found)
      i = target.end
      continue
    }

    if (ch === '\n') {
      endPipeline(i)
      i = readBodies(src, i + 1, waiting)
      // For an interpreter the body is code. An unquoted delimiter also lets
      // `$(...)` run inside it.
      for (const { owner, body, literal } of waiting) {
        // The shell writes a part of it, or there are two for one command.
        if (owner.heredoc || (!literal && /[$`]/.test(body))) owner.heredocUnclear = true
        owner.heredoc += body
        owner.heredocLiteral = literal
        if (!literal) nested.push(...expansions(body))
      }
      waiting = []
      start = i
      continue
    }

    if (literal) {
      current ??= word('')
      current.text += ch; current.bare += ch; i++
      continue
    }

    if (ch === ';' || ch === '&' || ch === '|') {
      if (ch === '|' && src[i + 1] !== '|') {
        endCommand(i)
        startPipe()
      } else endPipeline(i)
      i += src[i + 1] === ch || (ch === '|' && src[i + 1] === '&') ? 2 : 1
      start = i
      continue
    }

    // `((x = 1 << 2))` is arithmetic too.
    if (ch === '(' && src[i + 1] === '(' && !current) {
      const { inside, end, arithmetic, found } = readBalanced(src, i + 1)
      if (arithmetic) {
        current = word(inside, { quoted: true })
        nested.push(...found)
        i = end
        continue
      }
    }

    // Braces group commands only when they stand alone: `-m x{}` is one word.
    if (ch === '(' || ch === ')' || ((ch === '{' || ch === '}') && !current && /^([\s;&|)]|$)/.test(src[i + 1] ?? ''))) {
      const feeds = fed
      endCommand(i, ch === '(' && src[skipBlanks(src, i + 1)] === ')')
      depth += ch === '(' || ch === '{' ? 1 : -1
      groupEnded = ch === ')' || ch === '}'
      // In `ssh host < <(echo x)` the text goes to the command before.
      if (feeds && commands.length) commands[commands.length - 1].fed = true
      i++
      start = i
      continue
    }

    if (ch === ' ' || ch === '\t') { endWord(); i++; continue }

    current ??= word('')
    if (ch === '$') current.expanded = true
    current.text += ch; current.bare += ch; i++
  }

  if (waiting.length) throw new Unreadable('a heredoc is never closed')
  endCommand(src.length)
  if (test) throw new Unreadable('a `[[` is never closed')
  // `while ...; done <<< x` and `{ ...; } <<< x` give the text to every command
  // inside. Which ones are inside is not worked out: all those before get it.
  commands.forEach((c, at) => {
    c.input = `${c.words.filter((w) => w.redirect === '<<<').map((w) => w.text).join(' ')}\n${c.heredoc}`
    const closes = c.words[0].redirect || LOOP_ENDS.has(c.words[0].text)
    if (closes && (c.fed || c.input.trim())) for (const before of commands.slice(0, at)) before.fed = true
  })
  return { commands, nested, comment }
}

// --- Rules -------------------------------------------------------------------

const quote = (s) => `\`${s.length > 120 ? s.slice(0, 117) + '...' : s}\``
const runsInput = (name) => `\`${name}\` can run what it reads on standard input, and that text names git. Write the git command directly, in a call of its own.`

// Finds the command a segment runs, then decides. `context` says whether the
// segment is the whole Bash call, which is what the canonical form requires.
function judge(command, source, context, result) {
  const { deny } = result
  const all = command.words.filter((w) => !w.redirect)
  // A command found inside another one keeps both: its text is the same.
  command.text ??= `${command.raw}\n${command.words.map((w) => w.text).join(' ')}\n${command.heredoc}`
  const segmentNamesGit = (command.namesGit ??= NAMES_GIT.test(command.text))
  const sourceNamesGit = segmentNamesGit || context.namesGit
  // Text that names git reaches this command on standard input.
  const inputNamesGit = NAMES_GIT.test(command.input) || (command.fed && sourceNamesGit)

  // Skip assignments, wrappers and keywords.
  let k = 0
  let assigned = null
  let pager = null
  let skipped = 0
  let sudoShell = false
  for (;;) {
    for (; k < all.length && ASSIGNMENT.test(all[k].text); k++) {
      if (/^(GIT_)?PAGER=cat$/.test(all[k].text) && !all[k].expanded) pager = all[k].text
      else assigned = ASSIGNMENT.exec(all[k].text)[1]
    }
    if (k >= all.length) {
      if (sudoShell && inputNamesGit) deny(runsInput('sudo'))
      return
    }
    const name = baseName(all[k].text)
    if (!WRAPPERS.has(name) && !KEYWORDS.has(name)) break
    skipped++
    k++
    while (k < all.length && all[k].text.startsWith('-')) {
      const { text: option, expanded, bare } = all[k++]
      if (name === 'command' && /^-[vV]+$/.test(option)) return // `command -v git` only looks it up
      // An option written by the shell can be `-S` too.
      if (name === 'env' && sourceNamesGit && (/^-[A-Za-z]*S/.test(option) || isLong(option, '--split-string') || expanded || shellRewrites(bare))) {
        deny('`env -S` splits a string into a command that the guard cannot read, and the text names git. Write the command directly, without `-S`.')
        return
      }
      if (/^(sudo|doas)$/.test(name) && SUDO_SHELL.test(option)) sudoShell = true
      if (takesValue(name, option)) k++
    }
    if (name === 'timeout') k++ // the duration
  }

  const rest = all.slice(k)
  const head = rest[0]
  const name = baseName(head.text)
  const args = rest.slice(1)

  // What a function does with its standard input is not worked out: it can give it to
  // a shell. The output of git is not such a text: `git ls-files | f` passes.
  if (context.functions.has(head.text) && !command.defines && (namesProgram(command.input) || (command.fed && context.saysGit))) {
    deny(`${quote(head.text)} is a function of this command, and the text that it reads on standard input names git. A shell inside it would run that text. Write the git command directly, in a call of its own.`)
    return
  }

  if (isGit(head.text)) {
    judgeGit({ rest, assigned, pager, skipped, raw: command.raw, source, context, written: command.words.find(writesFile) }, result)
    return
  }
  const program = dashed(head.text)
  if (program) {
    judgeGit({ rest: [word('git'), word(program), ...args], assigned, pager, skipped: skipped + 1, raw: command.raw, source, context }, result)
    return
  }

  // The command name itself is built at run time: `g=git; $g commit`, or
  // `{git,push}`, which the shell turns into `git push`.
  const rewritten = head.expanded || head.text === '' || (shellRewrites(head.bare) && !['[', '[[', '{}'].includes(head.text))
  if (rewritten && (sourceNamesGit || /(^|\/)git-/i.test(head.text))) {
    deny(`${quote(head.text || '$(...)')} is the command name, but its value is known only at run time, and the text names git. Write \`git ...\` in full.`)
    return
  }

  const callback = CALLBACKS.has(name) && args.some((a) => /^-\w*C/.test(a.text))
  if (EVALUATORS.has(name) || callback) {
    // `source ./file` runs a file, `git ls-files | xargs wc -l` only reads.
    // Anything else is judged on the whole text.
    const literalFile = (name === 'source' || name === '.') && args.length > 0 && !args[0].expanded && !STDIN_FILE.test(args[0].text)
    const reader = name === 'xargs' && startsReader(args, source)
    if (literalFile || reader ? segmentNamesGit : sourceNamesGit) {
      deny(`\`${name}\` runs text that names git. A command built at run time cannot be checked in advance. Write the git command directly.`)
    }
    return
  }

  // What is left may run the words after it. They are judged like any other
  // command.
  const inner = (words) => judge({ ...command, words }, source, { ...context, root: false }, result)
  const language = languageOf(head.text)

  if (language) {
    const words = args.map((a) => a.text)
    // `node -v` prints a version. For other interpreters `-v` means other things.
    if (head.text === 'node' && words.join(' ') === '-v' && !args[0].expanded) return
    const script = scriptAt(language, words)
    if (sourceNamesGit && (runsCode(language, words) || script === -1)) {
      const code = writtenCode(language, args, command, `${source}\n${command.text}`, context, assigned)
      if (code === null) deny(`\`${name}\` runs code given as text or on standard input, and the command names git. Write the git command directly, in a call of its own.`)
      else if (code) result.shellCode.push(code)
      return
    }
    // `bash retry.sh git push` is judged like `./retry.sh git push`, and
    // `python3 -m dotenv run git push` like `dotenv run git push`.
    const module = language === 'python' && words[0] === '-m'
    judgeArguments(name, args.slice(script + 1), segmentNamesGit, module && inputNamesGit, inner, result)
    return
  }

  if (AWK.has(name)) {
    if (sourceNamesGit && args.some((a) => awkRunsCommand(a.text))) {
      deny(`This \`${name}\` program runs a command, and the text names git. Write the git command directly, in a call of its own.`)
    }
    return
  }

  if (LAUNCHERS.has(name)) {
    if (inputNamesGit) deny(runsInput(name))
    // The first word is a host, a file or an option, and `ssh test` does not run
    // `test`. A `#` glued to a word is a format of tmux, not a comment.
    else if (segmentNamesGit) {
      const text = args.map((a) => a.text.replace(GLUED_FLAG, '$1 $2').replace(/(^|\s)#(?=\S)/g, '$1\\#')).join(' ')
      result.more.push(name === 'watch' || name === 'parallel' ? text : `_ ${text}`)
    }
    return
  }

  if (TEXT_ONLY.has(name)) return

  // `find` says where the commands start. Each ends where the next one begins.
  const starts = args.flatMap((a, i) => (/^-(exec|execdir|ok|okdir)$/.test(a.text) ? [i + 1] : []))
  starts.forEach((from, n) => {
    const words = args.slice(from, starts[n + 1] && starts[n + 1] - 1)
    const length = words.findIndex((a) => a.text === ';' || a.text === '+')
    inner(length === -1 ? words : words.slice(0, length))
  })
  if (starts.length) return

  // `uv run - <<EOF` reads Python.
  const dash = name === 'uv' ? args.findIndex((a) => a.text === '-' || SCRIPT_FILE.test(a.text)) : -1
  if (args[dash]?.text === '-') inner([word('python'), ...args.slice(dash)])
  else judgeArguments(name, args, segmentNamesGit, inputNamesGit, inner, result)
}

// `docker exec` and the like do not say where the command starts. If the segment
// names git, or receives text that does, look for the command and judge it,
// together with any quoted argument that starts with `git `.
function judgeArguments(name, args, segmentNamesGit, inputNamesGit, inner, { deny, more }) {
  if (!segmentNamesGit && !inputNamesGit) return
  const shell = inputNamesGit && [name, ...args.map((a) => a.text)].find((x) => OPENS_SHELL.has(x))
  if (shell) {
    deny(runsInput(shell))
    return
  }
  const built = args.find(becomesGit)
  if (built) {
    deny(`The shell turns ${quote(built.text)} into a git command before it runs. Write \`git ...\` in full.`)
    return
  }
  const isWriter = (a) => DASHED_WRITERS.test(dashed(a.text) ?? '')
  const runsText = (a) => languageOf(a.text) || LAUNCHERS.has(a.text)
  const at = args.findIndex((a) => /^(.*\/bin\/)?git(\.exe)?$/i.test(a.text) || isWriter(a) ||
    runsText(a) || AWK.has(baseName(a.text)) || ['eval', 'xargs', 'env', 'sudo', 'doas'].includes(a.text))
  if (at !== -1 && (at < args.length - 1 || isWriter(args[at]) || (inputNamesGit && runsText(args[at])))) inner(args.slice(at))
  args.forEach(({ text }, i) => {
    const [, flag, value] = GLUED_FLAG.exec(text) ?? [null, args[i - 1]?.text, text]
    const code = /\s/.test(value) && NAMES_GIT.test(value)
    if (/^\s*git\s+\S/i.test(value) || (code && SHELL_FLAG.test(flag))) more.push(value)
    else if (code && CODE_FLAG.test(flag)) deny(`\`${name}\` runs code given as text, and the code names git. Write the git command directly, in a call of its own.`)
  })
}

// Whether `xargs` starts a program that only reads, or a linter. The reading of
// the options stops at the first word that is not a known one: that word must be
// the program, or `npx` and then a linter. Nothing up to there may be written by
// the shell.
function startsReader(args, source) {
  let i = 0
  for (;;) {
    const [option, value] = [args[i]?.text ?? '', args[i + 1]?.text ?? '']
    if (XARGS_OPTION.test(option)) i++
    else if (XARGS_OPTION_WITH_VALUE.some(([name, form]) => name.test(option) && form.test(value))) i += 2
    else break
  }
  const npx = args[i]?.text === 'npx'
  if (npx) i++
  const program = args[i]?.text ?? ''
  return (LINTERS.has(program) ? !DATA_ADDRESS.test(source) : !npx && TEXT_ONLY.has(baseName(program))) &&
    args.slice(0, i + 1).every((a) => !a.expanded && !shellRewrites(a.bare.replace('{}', '')))
}

// For an interpreter in a command that names git: what it runs, if the command
// shows all of it. The answer is shell code, to be judged like any other command;
// or '' if there is nothing more to read; or null, and then it is denied.
//
// Code written in full, in an argument or in a heredoc with a quoted delimiter, is
// judged alone: `git diff` before `node -e "console.log(1)"` does not matter. Code
// that comes from elsewhere is read only if git is just a folder in the command.
// A path can be cut down to `git` (`${g%/*}`), or its slash can become a space,
// so whatever is not in one of these forms stays denied.
function writtenCode(language, args, command, text, context, assigned) {
  const shell = language === 'shell'
  const onlyFolder = !namesProgram(text)
  // fish has another syntax.
  if (language === 'fish' || (shell && context.assignsShellText)) return null
  if (args.some((a) => a.expanded || shellRewrites(a.bare))) return null
  const words = args.map((a) => a.text)
  const starts = STARTS_PROGRAM[language]
  const safe = (code) => (shell ? code : starts.test(text) ? null : '')
  const alone = (own) => (!NAMES_GIT.test(own) && !(starts?.test(own) && /env/i.test(own)))
  const readsInput = command.fed || command.words.some((w) => /^<(?!<$)/.test(w.redirect || ''))

  // Code in an argument.
  const isCode = (w) => (shell ? SHELL_CODE_ALONE : CODE_OPTION[language]).test(w) || (language === 'deno' && w === 'eval') || (language === 'python' && w === '-m')
  const at = words.findIndex(isCode)
  if (at !== -1) {
    const code = words[at + 1] ?? ''
    if (!words.slice(0, at).every((w) => (shell ? SHELL_OPTION : /^-./).test(w))) return null
    if (shell && !/^[^-+]/.test(code)) return null
    if (onlyFolder) return safe(code)
    if (readsInput || command.heredoc) return null
    if (shell) return assigned && NAMES_GIT.test(code) ? null : code
    // All the words count: there can be more code after the first.
    return (code || words[at].includes('=')) && alone(words.join('\n')) ? '' : null
  }
  if (readsInput) return null
  // Code in a heredoc.
  if (command.heredoc) {
    const readsIt = words.length === 0 || (words[0] === '-' && (!shell || words.length === 1))
    if (!readsIt || command.heredocUnclear) return null
    if (onlyFolder) return safe(command.heredoc)
    return command.heredocLiteral && alone([...words, command.heredoc].join('\n')) ? (shell ? command.heredoc : '') : null
  }
  if (!onlyFolder) return null
  // A file, by any name. `run` and `exec` of deno and bun are not files.
  return language !== 'deno' && language !== 'bun' && /^(?!\/+(dev|proc)\/)[\w~./]/.test(words[0] ?? '') ? '' : null
}

// Whether word `i` is a script file, and not the value of an option.
const isScript = (language, words, i) => !words[i].startsWith('-') && SCRIPT_FILE.test(words[i]) &&
  !VALUE_OPTION[language]?.test(words[i - 1])

// Whether an interpreter runs code written in its arguments. A file name after
// that code is only an argument: `php -r '...' x.php`. An option after the file
// belongs to the script, so it counts only if its value names git.
function runsCode(language, words) {
  const option = CODE_OPTION[language]
  const subcommand = words.find((w) => w === CODE_SUBCOMMAND[language] || RUNS_NO_TEXT[language]?.includes(w))
  const script = words.findIndex((_, i) => isScript(language, words, i))
  return (subcommand && subcommand === CODE_SUBCOMMAND[language]) || words.some((w, i) =>
    (option.test(w) && (script === -1 || i < script || NAMES_GIT.test(words[i + 1]))) ||
    /^data:/i.test(w) || (w.startsWith('-') && NAMES_GIT.test(w)))
}

// Where the file that an interpreter runs is, or -1 if it runs the text on
// standard input. The first word that settles it decides: in `python3 - x.py` and
// `bash -s x.sh` the file name is only an argument, in `python3 x.py -` the dash
// is. For `node --test x.mjs` the answer is the end: no file gets the arguments.
// For `python3 -m x` it is the module, which gets them like a file.
function scriptAt(language, words) {
  const noText = RUNS_NO_TEXT[language] ?? []
  // For a shell, `-` only ends the options: `bash - x.sh` runs the file.
  const input = { shell: /^-[A-Za-z]*s/, fish: /^-[A-Za-z]*s/, python: /^-$|^-[^WXcm-]*i/, php: /^--?$/ }[language] ?? /^-$/
  for (const [i, text] of words.entries()) {
    if (input.test(text) || STDIN_FILE.test(text)) return -1
    if ((i === 0 || text.startsWith('--')) && text !== 'run' && [...noText, '--version'].includes(text)) {
      if (text !== '-m') return words.length
      if (MODULE_RUNS_CODE.test(words[1])) return -1
      return TEXT_MODULES.has(words[1]) || LINTERS.has(words[1]) ? words.length : 1
    }
    if (isScript(language, words, i)) return i
  }
  return words[0] === 'run' && noText.includes('run') ? words.length : -1 // `bun run build`
}

function judgeGit({ rest, assigned, pager, skipped, raw, source, context, written }, result) {
  const { deny } = result
  const args = rest.slice(1)

  if (assigned) {
    deny(`\`${assigned}=...\` in front of git changes its environment. A variable can make git run a program or read another configuration. Run the git command without it.`)
    return
  }

  // Options before the subcommand. `reading` is one that is allowed only with a
  // command that reads.
  let reading = pager
  let i = 0
  for (; i < args.length && args[i].text.startsWith('-'); i++) {
    const option = args[i]
    if (option.text === '-C') {
      const path = args[++i]
      if (!path || !insideProject(path)) {
        deny(`\`git -C ${path?.text ?? ''}\` works in another repository, with its own configuration and hooks. Only literal paths inside this project are allowed, without \`..\`.`)
        return
      }
      if (path.text !== '.' && !isAbsolute(path.text)) reading = `-C ${path.text}`
    } else if (option.text === '-c' && /^color\.ui=\w+$/.test(args[i + 1]?.text) && !args[i + 1].expanded) {
      reading = `-c ${args[++i].text}`
    } else if (!GLOBAL_ALLOWED.has(option.text)) {
      deny(`${quote(option.text)} before the subcommand is not allowed. Options such as \`-c\`, \`--git-dir\` or \`-p\` can inject configuration, move git to another repository or start a program.`)
      return
    }
  }
  const hasGlobals = i > 0
  const sub = args[i]
  if (!sub) return // `git`, `git --version`
  if (sub.expanded || sub.text === '' || shellRewrites(sub.bare)) {
    deny(`The git subcommand in ${quote(raw)} is built at run time, so the guard cannot tell whether it is \`commit\`. Write it in full.`)
    return
  }
  const name = sub.text
  const tail = args.slice(i + 1)
  const values = tail.map((w) => w.text)
  const runtime = tail.find((w) => w.expanded || shellRewrites(w.bare))

  if (reading && (Object.hasOwn(GATED, name) || changes(name, values))) {
    deny(`${quote(reading)} is allowed only before a git command that reads. Run \`git ${name}\` without it.`)
    return
  }

  const transport = TALKS_TO_REMOTE.has(name) && values.find(runsTransport)
  if (transport) {
    deny(`${quote(transport)} makes git run a transport program. Use an address with https, ssh, git or file.`)
    return
  }

  if (Object.hasOwn(GATED, name)) {
    if (context.tool !== 'Bash') {
      deny(`\`git ${name}\` cannot run from ${context.tool}. Run it as one Bash call, so that you are asked about it.`)
      return
    }
    if (context.comment) deny(`Remove the comment from \`git ${name}\`: the shell ignores what follows a \`#\`, so the prompt would show more than what runs. If the \`#\` is part of a name, put the name in single quotes.`)
    // Canonical means that the whole call is this one command, as plain text:
    // what the person approves is exactly what runs.
    const alone = context.root && context.commands === 1 && context.nested === 0 && raw === source.trim()
    const plain = rest[0].text === 'git' && !rest[0].quoted && !sub.quoted && !hasGlobals && skipped === 0
    if (!alone || !plain || !new RegExp(`^git[ \\t]+${name}(\\s|$)`).test(raw)) {
      deny(`${quote(raw)} is not in the plain form. Run \`git ${name} ...\` as one Bash call of its own: no \`&&\`, \`;\`, \`|\`, \`$(...)\`, heredoc or wrapper, and nothing between \`git\` and \`${name}\`.${name === 'commit' ? ' For a long message, repeat `-m` or put line breaks inside single quotes.' : ''}`)
      return
    }
    const hidden = runtime ?? tail.find((w) => w.disguised)
    if (hidden) {
      deny(`${quote(hidden.text || '$(...)')} in \`git ${name}\` is rewritten by the shell, so the prompt would not show what really runs. Write the value in full, or put it in single quotes.`)
      return
    }
    if (written) {
      deny(`Remove the redirection ${quote(`${written.redirect} ${written.text}`)} from \`git ${name}\`: the shell writes that file before git runs. Only \`2>&1\` and \`/dev/null\` are allowed.`)
      return
    }
    const problem = GATED[name](values)
    if (problem) deny(problem)
    else Object.assign(result, { gate: name, args: values })
    return
  }

  // Every command that shows commits or differences can also write them to any
  // file, which includes the files of the gate. Words after `--` count too: git
  // can read that `--` as the value of the option before it.
  if (tail.some((w) => isLong(w.text, '--output')) || (tail.some((w) => w.expanded) && OUTPUT_IN_TEXT.test(source))) {
    deny(`\`--output\` makes \`git ${name}\` write a file. Send the output to a file with \`>\` instead.`)
    return
  }
  const hidden = tail.find((w) => shellRewrites(w.bare) && /^-|[{,]-/.test(w.text))
  if (hidden) {
    deny(`${quote(hidden.text)} in \`git ${name}\` is rewritten by the shell and can become another option. Write it in full, or put it in single quotes if it is literal.`)
    return
  }

  if (READ_ONLY.has(name)) return

  if (Object.hasOwn(CONDITIONAL, name)) {
    // For the ones that take files, what follows `--` can only be a file name.
    const takesFiles = ['add', 'checkout', 'grep'].includes(name)
    const end = values.indexOf('--')
    const beforeFiles = end === -1 ? tail : tail.slice(0, end)
    if (runtime && !(takesFiles && beforeFiles.every((w) => !w.expanded && (!shellRewrites(w.bare) || FILE_PATTERN.test(w.bare))))) {
      deny(`\`git ${name}\` is allowed only in some forms, and ${quote(runtime.text || '$(...)')} is rewritten by the shell before git sees it. Write it in full${takesFiles ? ', or put `--` before the file names' : ', or put it in single quotes if it is literal'}.`)
      return
    }
    if (!CONDITIONAL[name].ok(values)) {
      deny(`${quote(['git', name, ...values].join(' '))} is not allowed. \`git ${name}\` is allowed only as: ${CONDITIONAL[name].forms}. If it is really needed, the person runs it in their own terminal.`)
    }
    return
  }

  deny(`\`git ${name}\` is not on the allowlist. Allowed: reading (status, log, diff, show, ...), staging, new branches, and \`git commit\`, \`push\`, \`merge\` or \`pull --ff-only\` alone in one call, which ask for approval. If \`git ${name}\` is really needed, the person runs it in their own terminal.`)
}

function insideProject(path) {
  if (path.expanded || shellRewrites(path.bare) || /^(~|$)/.test(path.text) || path.text.split(/[\\/]/).includes('..')) return false
  // It starts from a folder that a `cd` can have chosen, so it is only for reading.
  if (!isAbsolute(path.text)) return true
  const inside = relative(projectRoot, path.text)
  return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))
}

const COMMIT_LONG_WITH_VALUE = [
  '--message', '--file', '--template', '--reuse-message', '--reedit-message', '--author', '--date',
  '--cleanup', '--fixup', '--squash', '--trailer', '--pathspec-from-file',
]

function commitProblem(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') return null
    if (!a.includes('=') && hasLong([a], COMMIT_LONG_WITH_VALUE)) { i++; continue }
    let skips = isLong(a, '--no-verify')
    if (/^-[A-Za-z]/.test(a)) {
      // A group of short options, up to the first one that takes a value:
      // `-anm` contains `-n`, `-mnote` does not.
      for (let j = 1; j < a.length; j++) {
        if (a[j] === 'n') { skips = true; break }
        if ('mFtCc'.includes(a[j])) { if (j === a.length - 1) i++; break }
        if ('Su'.includes(a[j])) break
      }
    }
    if (skips) return `${quote(a)} on \`git commit\` skips the repository's own pre-commit checks. Fix the cause instead.`
  }
  return null
}

// The forms compared before the yes: a plain commit, `-a`, `-am` and `--amend`,
// with options that only touch the message or the signature. Null for any other
// form. The lists are closed: `-i` or `-o` in a group would change the files.
const MESSAGE_ONLY = /^(-m[^]+|-S[^]*|--(message|file|trailer|gpg-sign)=[^]*|--(no-edit|allow-empty|signoff|quiet|verbose|gpg-sign|no-gpg-sign))$/
const GROUP = /^-(?=.)[aqsv]*m?$/
function commitForm(args) {
  const form = { all: false, amend: false }
  for (let i = 0; i < args.length; i++) {
    const a = args[i], group = GROUP.test(a)
    if (a === '--all' || (group && a.includes('a'))) form.all = true
    if (a === '--amend') form.amend = true
    if ((group && a.endsWith('m')) || ['--message', '-F', '--file', '--trailer'].includes(a)) i++
    else if (!group && !['--all', '--amend'].includes(a) && !MESSAGE_ONLY.test(a)) return null
  }
  return form
}

// Whether a redirection can write a file, which is denied for the commands that
// ask. The shell opens it before git starts: `git commit -am x > log` empties
// `log`, and `-a` then commits it. Reading, a copy of another descriptor
// (`2>&1`) and `/dev/null` write nothing.
const writesFile = ({ redirect, text }) => Boolean(redirect) && !/^<+&?$/.test(redirect) &&
  text !== '/dev/null' && !(redirect.endsWith('&') && /^(\d+-?|-)$/.test(text))

// What the person reads about a commit. Whatever goes wrong here ends in NOT
// COMPARED, and the question is asked anyway.
function commitVerdict(event, args) {
  const form = commitForm(args)
  const asked = { id: event.tool_use_id, head: null, list: null, amend: form?.amend ?? args.some((a) => isLong(a, '--amend')) }
  const other = form ? null : ['Only a plain commit, -a, -am and', '--amend are compared before the yes.']
  let repo, lines
  try {
    if (other) throw null
    repo = openRepo(event.cwd ?? process.cwd())
    const now = staged(repo, form.all ? '-u' : null)
    lines = repo.merging ? ['Gate 2: NOT COMPARED.'] : describe('Gate 2', loadDiff(repo), now)
    if (form.amend) lines.push('It replaces the last commit.')
    asked.list = now
  } catch (error) {
    lines = ['Gate 2: NOT COMPARED.', ...(other ?? [why(error)]), 'It may differ from what was reviewed.', 'You will see it after the commit.']
  }
  try {
    repo ??= openRepo(event.cwd ?? process.cwd())
    if (repo.merging) lines.push(...MERGE)
    save(repo, 'asked.json', { ...asked, head: repo.head })
  } catch { /* after-commit.mjs then says NOT CHECKED */ }
  return lines
}

function pushProblem(args) {
  for (const a of args) {
    if (hasLong([a], ['--no-verify'])) return `${quote(a)} on \`git push\` skips the repository's own pre-push checks. Fix the cause instead.`
    if (hasLong([a], ['--receive-pack', '--exec'])) return `${quote(a)} on \`git push\` makes git run a program on the remote.`
    if (hasLong([a], ['--force', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '--prune']) || /^-[A-Za-np-z0-9]*[fd]/.test(a)) {
      return `${quote(a)} on \`git push\` can rewrite or delete history on the remote.`
    }
    if (/^[+:]./.test(a)) return `The refspec ${quote(a)} rewrites or deletes a branch on the remote.`
  }
  return null
}

// Pull and merge are allowed in a closed form: one option at most, then names.
// A pull needs its option: without it, `pull.rebase` in the configuration makes
// it a rebase.
// Without a `/` or a `:`, a remote is not a path, an address or a transport.
// `FETCH_HEAD` can hold more than one branch.
const REMOTE = /^\w[\w.-]*$/
const BRANCH = /^(?!.*\.\.|FETCH_HEAD$)\w[\w./@#-]*$/
const closedForm = (name, forms) => `\`git ${name}\` is allowed only as \`git ${name} ${forms}\`, with plain names. If another form is really needed, the person runs it in their own terminal.`

function pullProblem([option, ...names]) {
  const plain = /^--(ff-only|no-rebase)$/.test(option) && names.length <= 2 && names.every((name, i) => [REMOTE, BRANCH][i].test(name))
  return plain ? null : `Without \`--ff-only\` or \`--no-rebase\`, the configuration can turn \`git pull\` into a rebase, which rewrites local commits. ${closedForm('pull', '--ff-only [remote] [branch]` or `git pull --no-rebase [remote] [branch]')}`
}

function mergeProblem(args) {
  const names = args.slice(args[0] === '-m' ? 2 : /^--(ff-only|no-ff|no-edit)$/.test(args[0]) ? 1 : 0)
  const plain = names.length === 1 && BRANCH.test(names[0])
  return plain ? null : closedForm('merge', '[--ff-only | --no-ff | --no-edit | -m <text>] <one branch>')
}

// The subcommands that ask the person, with what can be wrong in their arguments.
const GATED = { commit: commitProblem, push: pushProblem, pull: pullProblem, merge: mergeProblem }

// `export GIT_X=...; git diff` passes the variable to git from another command
// of the same call. A plain `S=/tmp/x; git diff > $S/f` does not.
function exportedToGit(commands, source) {
  if (!NAMES_GIT.test(source)) return null
  let exportAll = false
  for (const c of commands) {
    const words = c.words.filter((w) => !w.redirect).map((w) => w.text)
    const name = baseName(words[0] ?? '')
    if (name === 'set' && words.some((w, i) => /^-[a-z]*a/.test(w) || (w === '-o' && words[i + 1] === 'allexport'))) exportAll = true
    const exports = ['export', 'declare', 'typeset', 'readonly'].includes(name) || (exportAll && words.every((w) => ASSIGNMENT.test(w)))
    if (!exports) continue
    for (const w of words) {
      // `GIT_X=...; export GIT_X` has no `=` in the export.
      const variable = w.replace(/\+?=[^]*/, '')
      if (GIT_ENVIRONMENT.test(variable)) return variable
    }
  }
  return null
}

// Whether a command that is not git itself has the word `git` in its text, as
// `echo 'git pull'` has. What is inside `$(...)` is not part of that text.
function saysGit({ words, heredoc }) {
  const first = words.find((w) => !KEYWORDS.has(w.text) && !WRAPPERS.has(w.text) && !ASSIGNMENT.test(w.text))
  return !(first && isGit(first.text)) && namesProgram(`${words.map((w) => w.text).join(' ')}\n${heredoc}`)
}

const MAX_SOURCES = 64

function analyse(call, tool) {
  const reasons = []
  const result = { gate: null, more: [], shellCode: [], deny: (reason) => reasons.push(reason) }
  // `around` says that the text around a source names git. It goes with the code
  // inside `$(...)` and backticks and with the code of a shell, which are then
  // judged as if they named git too.
  const queue = [{ source: call, around: false }]
  const seen = new Set()
  const functions = new Set()
  while (queue.length) {
    const { source, around } = queue.shift()
    const key = `${around} ${source}`
    if (seen.has(key)) continue
    if (seen.size >= MAX_SOURCES) {
      reasons.push(`The command nests more than ${MAX_SOURCES} commands. What the guard does not read it does not approve. Split it into separate calls.`)
      break
    }
    seen.add(key)
    const { commands, nested, comment } = scan(source)
    const namesGit = around || NAMES_GIT.test(source)
    const variable = exportedToGit(commands, source)
    if (variable) reasons.push(`\`${variable}\` is exported in a command that names git. Git would read it and could run a program or use another configuration.`)
    // In `$(case x in x) git push;; esac)` the first `)` is not the end.
    if (namesGit && commands.filter((c) => opens('case', c.words)).length > commands.filter((c) => c.words[0].text === 'esac').length) {
      reasons.push('A `case` inside `$(...)` cannot be read, and the command names git. Run it in a call of its own.')
    }
    // Bash expands some variables and runs what is inside (`BASH_ENV`, `PS4`).
    const assignsShellText = commands.some((c) => c.words.some((w) => ASSIGNMENT.test(w.text) && (/[$`]/.test(w.text) || NAMES_GIT.test(w.text))))
    for (const c of commands) if (c.defines) functions.add(c.defines)
    const context = {
      tool, root: source === call, commands: commands.length, nested: nested.length, comment, namesGit, assignsShellText,
      functions, saysGit: functions.size > 0 && commands.some(saysGit),
    }
    for (const c of commands) judge(c, source, context, result)
    queue.push(...nested.map((text) => ({ source: text, around: namesGit })))
    queue.push(...result.more.splice(0).map((text) => ({ source: text, around })))
    queue.push(...result.shellCode.splice(0).map((text) => ({ source: text, around: true })))
  }
  return { reasons, gate: result.gate, args: result.args }
}

// --- Input and output --------------------------------------------------------

const RECORD = /\.git\/+(worktrees\/+[^/\s]+\/+)?two-gates(?![\w.-])/i

function answer(decision, reason, updatedInput) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason, updatedInput },
  }))
}

function deny(reason) {
  answer('deny', reason)
  process.stderr.write(reason + '\n')
  process.exit(2)
}

function main() {
  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    deny('git-guard: the hook input is not readable JSON. A guard that cannot see denies.')
  }
  const tool = event?.tool_name
  if (typeof tool !== 'string') deny('git-guard: the hook input does not say which tool it is about. A guard that cannot see denies.')
  if (tool !== 'Bash' && tool !== 'Monitor') process.exit(0)
  const command = event.tool_input?.command
  // A Monitor call can watch a WebSocket instead of running a command.
  if (tool === 'Monitor' && command === undefined) process.exit(0)
  if (typeof command !== 'string') deny('git-guard: the command is missing or is not text.')

  try {
    projectRoot = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd())
  } catch {
    deny('git-guard: the current folder does not exist any more. Start again from a folder that exists.')
  }

  let verdict
  try {
    verdict = analyse(command, tool)
  } catch (error) {
    if (error instanceof Unreadable) deny(`git-guard: the command cannot be read (${error.message}). A guard that does not understand denies. Write it in a simpler form.`)
    deny(`git-guard: internal error (${error?.message ?? error}). Denied by design.`)
  }

  if (verdict.reasons.length) deny('Gate 2 (git-guard): ' + [...new Set(verdict.reasons)].join('\n'))
  if (verdict.gate !== 'commit' && RECORD.test(command)) {
    deny('Gate 2 (git-guard): the command names the folder of the record that the commit is compared with. Only the scripts of the plugin use it.')
  }
  // An `ask` rule in the settings hides the reason of a hook but not the
  // description of the call, so the text goes there. `updatedInput` replaces
  // the whole input: every other field is copied as it is.
  const ask = (lines, reason) => answer('ask', reason, { ...event.tool_input, description: lines.join('\n') })
  if (verdict.gate === 'push') {
    const lines = ['Gate 2: this sends commits to the', 'remote. Approve only if the diff', 'was reviewed.']
    ask(lines, lines.join(' '))
  }
  if (verdict.gate === 'commit') {
    const lines = commitVerdict(event, verdict.args)
    ask(lines, `${lines[0]} Approve only if the diff was reviewed.`)
  }
  if (verdict.gate === 'pull' || verdict.gate === 'merge') {
    const lines = ['Gate 2: NOT COMPARED.', `This ${verdict.gate} brings in changes that no`, 'recorded diff covers.']
    ask(lines, `${lines.join(' ')} Approve only if they were reviewed.`)
  }
  process.exit(0)
}

main()
