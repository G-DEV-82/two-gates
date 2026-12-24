#!/usr/bin/env node
// file-guard: keeps the gate from being taken apart by the session it guards.
//
// git-guard sees commands, not file edits. Without this hook a session could
// switch the gate off by editing `.claude/settings.json` or a git hook. It runs
// before every Edit, Write and NotebookEdit (PreToolUse) and denies the write
// when the file is one of those that make up the gate.
//
// To protect more files, list them in `.claude/protected-paths.txt` in your
// project: one path per line, relative to the project root, `#` at the start for
// a comment. A folder (`dir`, `dir/` or `dir/**`) protects everything in it. There
// are no other patterns: with a line such as `*.pem` every edit is denied.
//
// It can also be asked directly, and exits 2 if the path is protected:
//   node file-guard.mjs --check <path>
//
// Writes made by a shell command are not seen here. See "Limits" in the README.
// Like git-guard, it denies whatever it cannot read. No dependencies.

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

const PROJECT_ROOT = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd())
const USER_CONFIG = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const EXTRA_LIST = '.claude/protected-paths.txt'

// Each rule with its path. A folder protects everything in it.
const RULES = [
  ...['.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/**', EXTRA_LIST].map(inProject),
  ['user settings.json', join(USER_CONFIG, 'settings.json')],
  ['git configuration of the user', join(homedir(), '.gitconfig')],
  ['git configuration of the user', join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git/config')],
]
if (process.env.CLAUDE_PLUGIN_ROOT) RULES.push(['this plugin', process.env.CLAUDE_PLUGIN_ROOT])
// These are protected in any folder, by name.
const ANYWHERE = ['.git', '.githooks', '.husky']

function inProject(rule) {
  return [rule, resolve(PROJECT_ROOT, rule.replace(/(^|\/)\*\*$/, ''))]
}

function extraRules() {
  const file = join(PROJECT_ROOT, EXTRA_LIST)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
    const rule = inProject(line)
    // It would protect nothing, unless it is a name that exists: `app/[id]`.
    if (/[*?[\\]|^[!~]|\s#/.test(line.replace(/\/\*\*$/, '')) && line !== '**' && !existsSync(rule[1])) {
      deny(`file-guard: ${EXTRA_LIST} has a line that is not a path: \`${line}\`. Until the person corrects it, every edit is denied. Allowed: a file or a folder, without patterns.`)
    }
    return rule
  })
}

// The path with symbolic links resolved, also when the file, or the target of a
// link, does not exist yet.
function realPath(path) {
  let existing = path
  while (!lstatSync(existing, { throwIfNoEntry: false }) && dirname(existing) !== existing) existing = dirname(existing)
  const rest = relative(existing, path)
  if (existsSync(existing)) return join(realpathSync(existing), rest)
  return realPath(resolve(realpathSync(dirname(existing)), readlinkSync(existing), rest))
}

// Compared in lower case: on macOS and Windows `.GIT/config` is `.git/config`.
const plain = (path) => `${path.replaceAll('\\', '/').toLowerCase()}/`

// A git folder can have any name, as `.bare` next to its worktrees. A worktree
// can also be inside it, and that is ordinary work.
function inGitFolder(path) {
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return false
    if (['HEAD', 'objects', 'refs'].every((name) => existsSync(join(at, name)))) return true
  }
  return false
}

// The rule that protects this path, or null. Both the path and what is protected
// can be links, so each is compared as it is written and as it really is.
function protectedBy(path, cwd = '') {
  const given = resolve(PROJECT_ROOT, cwd, path.replace(/^~(?=\/|$)/, homedir()))
  const rules = [...RULES, ...extraRules()]
  for (const target of [given, realPath(given)]) {
    const folder = ANYWHERE.find((name) => plain(target).includes(`/${name}/`)) ?? (inGitFolder(target) && '.git')
    if (folder) return `${folder}/**`
    const rule = rules.find(([, at]) => [at, realPath(at)].some((root) => plain(target).startsWith(plain(root))))
    if (rule) return rule[0]
  }
  return null
}

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }))
  process.stderr.write(reason + '\n')
  process.exit(2) // the exit code that always blocks
}

function check(paths, cwd) {
  for (const path of paths) {
    const rule = protectedBy(path, cwd)
    if (rule) {
      deny(`Gate 2 (file-guard): \`${path}\` is protected by the rule \`${rule}\`. It is part of the gate, and a gate that a session can take apart is not a gate. If the change is needed, the person makes it in their own editor.`)
    }
  }
}

function main() {
  if (process.argv[2] === '--check') {
    if (!process.argv[3]) deny('file-guard: `--check` needs a path.')
    check([process.argv[3]])
    process.exit(0)
  }

  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    deny('file-guard: the hook input is not readable JSON. A guard that cannot see denies.')
  }
  if (!['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(event?.tool_name)) process.exit(0)

  const input = event.tool_input ?? {}
  const paths = [input.file_path, input.notebook_path, input.path, ...(Array.isArray(input.edits) ? input.edits.map((e) => e?.file_path) : [])]
    .filter((p) => typeof p === 'string' && p !== '')
  if (paths.length === 0) deny('file-guard: the call names no file. What the guard cannot see it does not approve.')
  check(paths, event.cwd)
  process.exit(0)
}

try {
  main()
} catch (error) {
  deny(`file-guard: internal error (${error?.message ?? error}). Denied by design.`)
}
