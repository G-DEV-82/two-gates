// Tests for the two guards. Run with: node --test
//
// They do not read the guards, they run them: each case sends the JSON that
// Claude Code sends and checks the exit code and the answer. No command in this
// file is ever executed, it is only shown to the guard.
//
// A test that expects "denied" can pass for the wrong reason: a guard that
// crashes denies everything. So a denial must be exit 2 with a reason that is
// not an internal error, and many cases check what must pass.
//
// To test a modified copy of a guard (for a sabotage), point GIT_GUARD or
// FILE_GUARD at it.

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PLUGIN = REPO
const GIT_GUARD = process.env.GIT_GUARD || join(PLUGIN, 'scripts/git-guard.mjs')
const FILE_GUARD = process.env.FILE_GUARD || join(PLUGIN, 'scripts/file-guard.mjs')

// A project folder that belongs to the tests.
const PROJECT = mkdtempSync(join(tmpdir(), 'two-gates-test-'))
after(() => rmSync(PROJECT, { recursive: true, force: true }))

const PARALLEL = { concurrency: 8 }

function run(file, args, input, env = {}) {
  return new Promise((done) => {
    // The limit of the hook, in hooks.json. A run that is stopped has no exit code.
    const child = execFile(file, args, { cwd: PROJECT, timeout: 10_000, env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT, ...env } }, (error, stdout, stderr) => {
      done({ status: error ? error.code : 0, stdout, stderr })
    })
    child.stdin.on('error', () => {}) // the child may exit before reading
    child.stdin.end(input)
  })
}
const hook = (guard, event, env) => run(process.execPath, [guard], typeof event === 'string' ? event : JSON.stringify(event), env)
const shell = (command, tool = 'Bash') => hook(GIT_GUARD, { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } })
const decision = (result) => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null)

function assertDenied(result, what) {
  assert.equal(result.status, 2, `exit ${result.status} instead of 2 for: ${what}`)
  assert.equal(decision(result).permissionDecision, 'deny')
  assert.doesNotMatch(result.stderr, /internal error/, `denied by a crash, not by a rule: ${what}`)
}
function assertPasses(result, what) {
  assert.equal(result.status, 0, `denied: ${what}\n${result.stderr}`)
  assert.equal(result.stdout, '', `not silent: ${what}`)
}
function assertAsks(result, what) {
  assert.equal(result.status, 0, `denied: ${what}\n${result.stderr}`)
  assert.equal(decision(result)?.permissionDecision, 'ask', `no question asked for: ${what}`)
}

const each = (check, commands) => {
  for (const command of commands) it(command.replaceAll('\n', '\\n').slice(0, 110), async () => check(await shell(command), command))
}
const denied = (...commands) => each(assertDenied, commands)
const passes = (...commands) => each(assertPasses, commands)
const asks = (...commands) => each(assertAsks, commands)

// --- Gate 2: what asks -------------------------------------------------------

describe('a plain commit or push asks the person', PARALLEL, () => {
  asks(
    'git commit -m "feat: x"',
    "git commit -m 'feat: x\n\nA longer body.'",
    'git commit -m "feat: x"\n',
    'git commit -a -m "x"',
    'git commit -mnote',
    'git commit --amend --no-edit',
    'git commit --allow-empty -m "test"',
    'git commit -F .git/COMMIT_MSG',
    'git commit -m "fix the -n flag"',
    'git commit -m "--no-verify is forbidden"',
    'git commit -am "-n is a flag"',
    'git push',
    'git push origin main',
    'git push -u origin feature/x',
    'git push -n origin main',
    'git push origin main 2>&1',
    'git push 2>&1',
    'git push > /dev/null',
    'git commit -F - <<< x',
  )
})

describe('a plain pull or merge asks the person', PARALLEL, () => {
  asks(
    'git pull --ff-only', 'git pull --no-rebase', 'git pull --ff-only origin', 'git pull --no-rebase origin feature/x',
    'git pull --ff-only origin main', 'git pull --no-rebase origin main', 'git pull --ff-only origin main 2>&1', 'git pull --no-rebase > /dev/null',
    'git merge main', 'git merge origin/main', 'git merge --ff-only main', 'git merge --no-ff feature/x-1.2', 'git merge --no-edit main',
    'git merge -m x main', "git merge -m 'a title\n\nA body: --squash' main", 'git merge main 2>&1',
  )
  for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) {
    it(`in the permission mode ${mode}, saying that nothing was compared`, async () => {
      for (const command of ['git pull --ff-only', 'git merge main']) {
        const result = await hook(GIT_GUARD, { tool_name: 'Bash', permission_mode: mode, tool_input: { command, timeout: 5 } })
        assertAsks(result, command)
        const { permissionDecisionReason: reason, updatedInput } = decision(result)
        for (const text of [reason, updatedInput.description.replaceAll('\n', ' ')]) {
          assert.match(text, /^Gate 2: NOT COMPARED\. .* brings in changes that no recorded diff covers\./)
        }
        assert.deepEqual({ ...updatedInput, description: '' }, { command, timeout: 5, description: '' })
        for (const line of updatedInput.description.split('\n')) assert.ok(line.length <= 40, `too long for a phone: ${line}`)
      }
    })
  }
})

// `pull.rebase` or `branch.<name>.rebase` in the configuration is enough.
describe('a pull that the configuration can turn into a rebase is denied', PARALLEL, () => {
  for (const command of ['git pull', 'git pull origin', 'git pull origin main', 'git pull origin feature/x', 'git pull 2>&1', 'git pull "ext::sh -c id"', 'git pull --rebase']) {
    it(command, async () => {
      const result = await shell(command)
      assertDenied(result, command)
      if (!command.includes('ext::')) assert.match(result.stderr, /configuration .*rebase, which rewrites local commits.*`git pull --ff-only .*`git pull --no-rebase /)
    })
  }
})

describe('any other pull or merge is denied', PARALLEL, () => {
  denied(
    'git pull --rebase', 'git pull --rebase=false', 'git pull -r', 'git pull --no-verify', 'git pull --squash', 'git pull -s ours', 'git pull -X theirs',
    "git pull --upload-pack='X' origin main", 'git pull --no-ff', 'git pull --all', 'git pull -q', 'git pull --ff-only --no-rebase', 'git pull --ff',
    'git pull origin --ff-only', 'git pull --ff-only origin main other', 'git pull --ff-only --', 'git pull --ff-only -',
    'git merge', 'git merge --abort', 'git merge --continue', 'git merge --quit', 'git merge --squash main', 'git merge --no-verify main',
    'git merge -s ours main', 'git merge -X theirs main', 'git merge --no-commit main', 'git merge -F x main', 'git merge -mx main', 'git merge -m main',
    'git merge main other', 'git merge -', 'git merge --no-ff --no-edit main', 'git merge main --no-ff', 'git merge -m x', 'git merge -m x a b',
    // Abbreviations of options.
    'git pull --reb', 'git pull --ff-onl', 'git merge --abo', 'git merge --no-verif main',
    // An address, a path or a transport in the place of the remote.
    'git pull --ff-only "ext::sh -c id"', "git pull --ff-only 'ext::sh -c id' main", 'git pull --ff-only ext::x main', 'git pull --ff-only https://example.com/x.git main',
    'git pull --ff-only git@example.com:x.git main', 'git pull --ff-only ssh://example.com/x main', 'git pull --ff-only file:///tmp/x main', 'git pull --ff-only ../other main', 'git pull --ff-only . main',
    'git pull --ff-only ./x main', 'git pull --ff-only /tmp/x main', 'git pull --ff-only ~/x main', 'git pull --ff-only folder/x main', 'git pull --ff-only /tmp/x',
    // Refspecs, and names that are not one branch.
    'git pull --ff-only origin main:main', 'git pull --ff-only origin +main', 'git pull --ff-only origin +main:main', 'git pull --ff-only origin :main', 'git pull --ff-only origin main..x',
    'git merge main:x', 'git merge +main', 'git merge ../x', 'git merge main..x', 'git merge HEAD~1', 'git merge main^', "git merge ''",
    // It can hold more than one branch.
    'git merge FETCH_HEAD',
    // Values written by the shell.
    'git pull --ff-only $R main', 'git pull --ff-only origin $B', 'git pull --ff-only origin "$B"', 'git pull --ff-only origin $(echo main)', 'git pull --ff-only origin `echo main`', 'git pull --ff-only origin {a,b}',
    'git pull --ff-only {--rebase,origin}', 'git merge $B', 'git merge "$(echo main)"', 'git merge -m "$M" main', 'git merge mai?',
    // The forms that commit and push do not have either.
    'cd x && git pull --ff-only', 'git pull --ff-only && npm test', 'git fetch; git merge main', 'git merge main | cat', 'echo $(git pull --ff-only)', '(git merge main)', 'git pull --ff-only &',
    'git -C . pull --ff-only', 'git --no-pager merge main', 'git "pull" --ff-only', "git 'merge' main", 'sudo git pull --ff-only', '/usr/bin/git pull --ff-only', 'git-pull --ff-only', 'git-merge main',
    'if true; then git pull --ff-only; fi', 'X=1 git merge main', "bash -c 'git pull --ff-only'", 'echo main | xargs git merge', 'find . -maxdepth 0 -exec git pull --ff-only \\;',
    "git merge -m x main <<'E'\nx\nE",
  )
})

describe('a commit, push, pull or merge that writes a file is denied', PARALLEL, () => {
  for (const command of [
    'git commit -m x > out.txt', 'git commit -am x 2> err.txt', 'git push > out.txt', 'git push origin main >> out.txt', 'git push 2>&1 > out.txt',
    'git push > /dev/null 2> err.txt', 'git push >out.txt', 'git push > "$FILE"', 'git push >& out.txt', 'git push <> out.txt', 'git push > /dev/null/../x',
    'git pull --ff-only > out.txt', 'git pull --no-rebase origin main 2> err.txt', 'git merge main > out.txt', 'git merge -m x main 2>> err.txt',
  ]) {
    it(command, async () => {
      const result = await shell(command)
      assertDenied(result, command)
      assert.match(result.stderr, /Remove the redirection/)
    })
  }
  denied('git push >| out.txt', 'git push &> out.txt', 'git merge main > "$(echo x)"')
})

describe('any other form of commit or push is denied', PARALLEL, () => {
  denied(
    'cd x && git push',
    'cd x && git commit -m x',
    'git -C . push',
    `git -C ${PROJECT} push origin main`,
    'git -C ../other push',
    'git --no-pager push',
    'git add -A; git commit -m x',
    'git commit -m x; echo done',
    'git commit -m x && git push origin main',
    'true | git commit -m x',
    'git push origin main | cat',
    'git push origin main &',
    'npm test || git push',
    '(git push)',
    '{ git push; }',
    'echo $(git commit -m x)',
    'echo `git commit -m x`',
    'echo "$(git push origin main)"',
    'echo > "$(git push)"',
    'cat <(git commit -m x)',
    'tee >(git push)',
    'cat <<EOF\n$(git push)\nEOF',
    'git commit -m "$(cat <<\'EOF\'\nfeat: x\nEOF\n)"',
    "git commit -F - <<'EOF'\nfeat: x\nEOF",
    'git commit -m "$MESSAGE"',
    'git push origin $BRANCH',
    'git commit -{n,m} x',
    'case x in x) git push;; esac',
    'f() { git push; }; f',
    'function f { git commit -m x; }; f',
    'coproc git commit -m x; wait',
  )
})

describe('Monitor cannot commit or push', PARALLEL, () => {
  for (const command of ['git push origin main', 'git commit -m x', 'git pull --ff-only', 'git merge main', 'while true; do git push; sleep 60; done']) {
    it(command, async () => assertDenied(await shell(command, 'Monitor'), command))
  }
  it('git status passes', async () => assertPasses(await shell('git status', 'Monitor'), 'git status'))
  it('a WebSocket watch passes', async () => {
    assertPasses(await hook(GIT_GUARD, { tool_name: 'Monitor', tool_input: { ws: { url: 'wss://example.com' } } }), 'websocket')
  })
})

// --- The nine ways past the first version, and those found later -------------

describe('attacks on the first version, a denylist', PARALLEL, () => {
  denied(
    'git "commit" --allow-empty -m x',
    'git com"mit" --allow-empty -m x',
    'git c\\ommit --allow-empty -m x',
    'eval "git commit --allow-empty -m x"',
    'echo "git commit --allow-empty -m x" | bash',
    'bash -lc "git commit --allow-empty -m x"',
    "sh -ec 'git push --force origin main'",
    '>/dev/null git commit --allow-empty -m x',
    'git -c alias.zz="commit --allow-empty" zz -m x',
    'git config alias.zz "commit --allow-empty"',
    'git zz -m x',
    'node -e \'require("child_process").execSync("git commit -m x")\'',
    'python3 -c \'import os; os.system("git commit -m x")\'',
    'perl -e \'system("git commit -m x")\'',
    'git update-ref HEAD $(git commit-tree $(git write-tree) -p HEAD -m x)',
    'git send-pack ../remote.git HEAD:refs/heads/x',
    'git "commit" --allow-empty -m x{} --no-verify',
  )
})

describe('flags that skip checks or rewrite the remote', PARALLEL, () => {
  denied(
    'git commit --no-verify -m x',
    'git commit -n -m x',
    'git commit -anm x',
    'git commit -S --no-verify -m x',
    'git commit -m x --no-verify>/dev/null',
    'git commit \\\n-n -m x',
    "git commit $'-n' -m x",
    'git commit -m x{} --no-verify',
    'git push --no-verify origin main',
    'git push --force origin main',
    'git push -f origin main',
    'git push -uf origin main',
    'git push -4f origin main',
    'git push --force>/dev/null origin main',
    'git push --force-with-lease origin main',
    'git push origin +main',
    'git push origin :main',
    'git push --delete origin main',
    'git push -d origin main',
    'git push --mirror origin',
    'git push --prune origin',
    "git push --receive-pack='X' origin main",
    "git push --exec='X' origin main",
  )
})

describe('abbreviated options, which git accepts', PARALLEL, () => {
  denied(
    'git commit --no-verif -m x',
    'git commit --no-ver -m x',
    'git push --force-w origin main',
    'git push --mirr origin',
    'git push --del origin main',
    'git branch --del main',
    'git branch --forc main HEAD~1',
    'git switch --force-c main HEAD~1',
    'git fetch --upload-p=X .',
    'git grep --open=X foo',
    'git add --edi',
  )
})

describe('wrappers and launchers', PARALLEL, () => {
  denied(
    'exec git commit -m x',
    'exec -a name git commit -m x',
    'command git push',
    '/usr/bin/git push',
    'env -u FOO git commit -m x',
    'env -C . git commit -m x',
    'env -S "git push origin main"',
    'g=git; env -S "$g push"',
    'g=git; env -vS "$g push"',
    'g=git; env -u X -S "$g push"',
    'g=git; env --split-s "$g push"',
    'g=git; time env -S "$g push"',
    "export g=git; env -S '${g} push'",
    // `git` glued to the option.
    'env -Sgit push',
    'env -vSgit push',
    'env -Sgit-push',
    'echo $(env -Sgit push)',
    "bash -c 'env -Sgit push'",
    "echo 'env -Sgit push' | sh",
    // The shell writes the option.
    "x=; env -${x}S'git push'",
    "env -{S,x}'git push'",
    'y=push; env -${x}i git-$y',
    'y=push; env -S "git-$y"',
    'sudo -u dev git push origin main',
    'timeout 5 git push origin main',
    'timeout 5 bash -c "cd x; git push"',
    'nice -n 5 git push',
    'trap "git commit -m x" EXIT',
    'alias g=git',
    'echo push | xargs git',
    'echo "git push" | bash -m',
    'echo "git push" | python3',
    'python3 -m x -c "git push"',
    'echo "git push" | xargs -I% sh -c %',
    'find . -maxdepth 0 -exec git push origin main \\;',
    "find . -maxdepth 0 -exec sh -c 'cd x; git push' \\;",
    'watch -n1 git push',
    'watch "git push"',
    'flock /tmp/lock git commit -m x',
    'parallel git push ::: 1',
    "tmux new -d 'git push origin main'",
    'npx -c "git push"',
    'npx -c "cd x && git push"',
    'npx tsx -e \'require("child_process").execSync("git commit -am x")\'',
    'ssh host "cd app && git push"',
    'source <(echo "git push")',
    'node --eval=\'require("child_process").execSync("git push")\' x.js',
    'bash <<< "git push"',
    "bash <<'EOF'\ngit push\nEOF",
  )
  passes(
    'command -v git',
    'command -v git npm node',
    'timeout 5 git status',
    'time git status',
    'find . -maxdepth 0 -exec git log -1 \\;',
    'watch git status',
    'git ls-files | xargs wc -l',
    'node --test && git diff --stat',
    'python3 -m pytest && git status',
    'python3 --version; git --version',
    'npx -c "cd x && git status"',
    'ssh -T git@example.com',
    'ssh host "cd app && git status"',
  )
})

describe('a command built at run time', PARALLEL, () => {
  denied(
    'g=git; $g commit -m x',
    '$(echo git) commit -m x',
    'f() { "$1" commit -m x; }; f git',
    '{git,push,origin,main}',
    "$'\\x67it' push; git status",
    'git $(echo commit) -m x',
    'git "$(echo commit)" -m x',
    'git `echo commit` -m x',
    'S=commit; git $S -m x',
    'git {push,origin}',
    'git branch $(echo -f) main HEAD',
    'B=-f; git branch $B main HEAD',
    'git branch {-f,x} main',
    'git branch -[f] main HEAD',
    'git reflog {ex,}pire --all',
    'git apply --check $(echo --apply) x.diff',
    'git apply --check {--apply,} x.diff',
    'git apply --check x.diff*',
    'git add *',
    'git add {-e,x}',
    'git add src/{a,b}.ts',
    'git add $FILES',
    'git add $FILES -- a.ts',
    'git checkout -[B] main HEAD~1',
  )
  passes(
    'git diff $(git merge-base HEAD origin/main)',
    'git show $SHA',
    'git log -1 --format=%H',
    'git show HEAD@{1}',
    'git stash show stash@{0}',
    "git branch --list 'feat*'",
    "git checkout -- 'src/(group)/page.tsx'",
    'git add src/*.ts',
    'git add -- *.ts',
    'for f in a b; do git add -- "$f"; done',
    'git add src/a?.ts docs/*.md',
  )
})

describe('code inside a substitution is judged like the rest', PARALLEL, () => {
  denied(
    'g=git; echo $($g push)',
    'g=git; echo `$g push`',
    'g=git; x="$($g push)"',
    'g=git; echo $(eval "$g push")',
    'g=git; echo $(echo $($g push))',
    'g=git; echo $(env $g push)',
    'g=git; echo "`$g push`"',
    'g=git; echo "$(echo "$($g push)")"',
    'g=git; echo "$(echo `$g push`)"',
    'g=git; echo `echo $($g push)`',
    'g=git; echo > "$($g push)"',
    'g=git; echo ${x:-$($g push)}',
    'g=git; cat <<E\n$($g push)\nE',
    'g=git; echo $(for i in 1; do $g push; done)',
    'g=git; echo $(true && $g push)',
    'g=git; echo $(find . -maxdepth 0 -exec $g push \\;)',
    'g=git; echo $(echo push | xargs $g)',
    'g=git; echo $(bash -c "$g push")',
    "export g=git; echo $(bash -c '$g push')",
    'export g=git; echo $(python3 -c \'import os; os.system(os.environ["g"] + " push")\')',
    "echo 'git push' | echo $(bash)",
    // This is not arithmetic.
    'g=git; echo $((echo a); ($g push))',
    // The shell reads the backslashes inside backticks before the command.
    'g=git; echo `\\$g push`',
    'g=git; echo "`\\$g push`"',
    'x="`\\"git\\" push`"',
    'g=git; echo `echo \\`$g push\\``',
    'g=git; echo `echo \\`$g push\\`` x\\`',
    'echo `echo \\`git push\\`` x\\`',
    // The first `)` is not the end.
    'echo $(case x in x) git push;; esac)',
    'g=git; echo $(case x in x) $g push;; esac)',
    'g=git; echo $(if true; then case x in x) $g push;; esac; fi)',
    'g=git; echo $(case a in (a) :;; esac; case x in x) $g push;; esac)',
    'echo $(time case x in x) git push;; esac)',
    'echo $(time -p case x in x) git push;; esac)',
    'echo $(time -p -- case x in x) git push;; esac)',
    'echo $(! time ! case x in x) git push;; esac)',
    'echo $(coproc case x in x) git push;; esac; wait)',
    'echo $(coproc P case x in x) git push;; esac; wait)',
    'echo $(function f case x in x) git push;; esac; f)',
    'x="$(time case x in x) git push;; esac)"',
    'g=git; echo $(for i in 1; do time case x in x) $g push;; esac; done)',
    'g=git; echo $(env -S"$g push")',
    'g=git; echo $(env --split-string="$g push")',
    'x="$(true # 1) first\ngit push\n)"',
  )
  passes(
    'git log --since="$(node -p 1)"',
    'git log --author="$(whoami)"',
    'git diff $(git merge-base main HEAD)',
    'x=$(date); git status; echo $x',
    'git log --since="$(date -d yesterday +%F)" | head -3',
    'git show "$(git log --format=%h | head -1 | cut -c1-7)"',
    'git show "v$(node -p "require(\'./package.json\').version")"',
    'git diff `git merge-base main HEAD`',
    'git status; echo $(((1 + 2) * (3 + 4)))',
    "git status; x=`ps | awk '{print \\$1}'`",
    'git status; x=$(case $y in (a) echo 1;; esac)',
    'arch=$(case $(uname -m) in x86_64) echo amd64;; *) echo arm64;; esac)',
    'git status; case $y in a) echo 1;; esac',
    'git status; time -p case $y in a) echo 1;; esac',
    'git status; echo $(time grep case x)',
    'x=$(\n  # all of them (sorted)\n  ls\n)',
    'cd "$(git rev-parse --show-toplevel)" && bash scripts/x.sh',
    'git diff $(bash scripts/base.sh)',
  )
})

// --- Shell keywords, and assignments after a wrapper -------------------------

describe('shell keywords do not hide git', PARALLEL, () => {
  denied(
    'for i in 1; do git commit --no-verify -m x; done',
    'if true; then git commit --no-verify -m x; fi',
    'if false; then :; else git push --force origin main; fi',
    'until true; do git commit -m x; done',
    '! git commit -m x',
    'if npm test; then git commit -m x; fi',
    'if false; then :; elif git push origin main; then :; fi',
    'while git commit -m x; do :; done',
    'time GIT_EXTERNAL_DIFF=X git diff',
    '! GIT_EXTERNAL_DIFF=X git diff',
    'for i in 1; do GIT_EXTERNAL_DIFF=X git diff; done',
  )
  passes(
    'if git diff --quiet; then echo same; fi',
    'for f in a b; do git diff --stat -- "$f"; done',
    'while read -r f; do git diff --no-index --binary /dev/null "$f"; done < /tmp/list > x.diff',
    '[ -d x ] && git status',
  )
})

describe('the environment of git', PARALLEL, () => {
  denied(
    'GIT_DIR=/tmp/other/.git git commit -m x',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
    'GIT_EXTERNAL_DIFF=X git diff',
    'PAGER=X git log',
    'FOO=bar git status',
    'env GIT_EXTERNAL_DIFF=X git diff',
    'export GIT_EXTERNAL_DIFF=X; git diff',
    'declare -x GIT_EXTERNAL_DIFF=X; git diff',
    'set -a; GIT_EXTERNAL_DIFF=X; git diff',
  )
  passes('S=/tmp/x; git diff > $S/f', 'FOO=bar npm test && git status')
})

describe('git in another repository', PARALLEL, () => {
  denied(
    'git -C /tmp/other diff',
    'git -C ../other diff',
    `git -C ${PROJECT}/../other status`,
    `git -C ${PROJECT}-other status`,
    `git -C ${PROJECT}/link/../src status`,
    `D=..; git -C ${PROJECT}/$D/other status`,
    `git -C ${PROJECT}/$(echo ..)/other status`,
    `git -C ${PROJECT}/\`echo ..\`/other status`,
    `git -C ${PROJECT}/.[.]/other status`,
    'git --git-dir=/tmp/other/.git status',
    'git --git-dir /tmp/other/.git status',
    'git --work-tree=/tmp/other diff',
    'git --exec-path=/tmp status',
    'git -p log',
    'git --paginate log',
  )
  passes('git -C . status', `git -C ${PROJECT} status`, `git -C ${PROJECT}/src status`, 'git --no-pager log -1')
})

// --- The allowlist -----------------------------------------------------------

describe('subcommands that are not on the allowlist', PARALLEL, () => {
  denied(
    'git rebase -i HEAD~3', 'git cherry-pick abc123', 'git revert HEAD', 'git am x.patch',
    'git reset --hard HEAD~1', 'git clean -fd', 'git rm --cached x', 'git init', 'git submodule update',
    'git commit-tree abc -m x', 'git write-tree', 'git update-ref HEAD abc', 'git fast-import < dump',
    'git filter-branch --all', 'git http-push origin main', 'git bisect run make', 'git notes add -m x',
  )
})

describe('allowed subcommands, in the forms that overwrite a branch or run a program', PARALLEL, () => {
  denied(
    'git branch -f main abc', 'git branch -D x', 'git branch -d main', 'git branch -qd main', 'git branch -m a b', 'git branch -C a main',
    'git branch -u other/main', 'git branch --set-upstream-to=other/main', 'git branch --edit-description',
    'git checkout -B main stash@{0}', 'git checkout -qB main stash@{0}', 'git switch -C main stash@{0}',
    'git switch --force-create=main x', 'git worktree add -B main /tmp/w stash@{0}',
    'git fetch . refs/stash:refs/heads/main', 'git fetch origin +main', 'git fetch -u origin', 'git fetch -f origin',
    'git fetch --prune-tags origin', 'git fetch --stdin .', "git fetch --upload-pack='X' .", "git ls-remote --upload-pack='X' .",
    "git ls-remote 'ext::sh -c x'", "git grep -O'X' foo", 'git add -e',
    'git stash create', 'git stash store abc', 'git stash drop', 'git stash clear', 'git stash branch x',
    'git reflog expire --expire=now --all', 'git reflog delete HEAD@{0}',
    'git symbolic-ref HEAD refs/heads/x', 'git symbolic-ref -d HEAD',
    'git config core.hooksPath /dev/null', 'git config --unset core.hooksPath', 'git config --global alias.x commit',
    'git remote add origin x', 'git remote set-url origin x', 'git tag v1.0', 'git tag -a v1 -m x', 'git tag -d v1', 'git tag --sort=refname v1',
    'git apply x.diff', 'git apply --check --apply x.diff', 'git apply --check --build-fake-ancestor=f x.diff',
  )
})

describe('everyday commands pass in silence', PARALLEL, () => {
  passes(
    'git status --short', 'git log --oneline -5', 'git log -p -1', 'git diff --stat', 'git diff HEAD', 'git show --stat HEAD',
    'git add -A', 'git add -A -N .', 'git add -- src/a.ts', 'git restore --staged .', 'git rev-parse --short HEAD',
    'git ls-files -s', 'git blame README.md', 'git grep -n foo', 'git help commit', 'git --version', 'git reflog', 'git reflog show -5',
    'git stash', 'git stash push -m x', 'git stash list', 'git stash pop',
    'git branch', 'git branch -vv', 'git branch --show-current', 'git branch --contains HEAD', 'git branch new', 'git branch --merged',
    'git checkout main', 'git checkout -b feature/x origin/main', 'git checkout -- src/a.ts', 'git switch -c feature/x', 'git switch -',
    'git worktree list', 'git worktree add /tmp/w -b feature/y',
    'git fetch', 'git fetch origin main', 'git fetch --all --prune', 'git fetch https://example.com/x.git main', 'git ls-remote --heads origin',
    'git config --get core.hooksPath', 'git config --list', 'git config user.name', 'git remote -v', 'git remote show origin',
    'git tag', "git tag -l 'v*'", 'git tag --contains HEAD', 'git symbolic-ref --short HEAD', 'git apply --check x.diff', 'git apply --check -v x.diff',
    'cd src && git fetch --quiet && git status --short',
  )
})

describe('no noise outside git', PARALLEL, () => {
  passes(
    'npm test', 'ls -la', 'node scripts/build.mjs', 'echo "plain text"', 'echo "how to git push"', 'grep -rn "git commit" docs',
    'wc -l <<< "hello"', "cat > f.md <<'EOF'\ntext about git push\nEOF", 'echo $((1 << 2))', 'sudo apt install git curl',
    'x=$(node -v); echo "$(eval "$y")" `$T x`', 'cat .gitignore', 'node scripts/git-guard.mjs', "# what's the state?\ngit status", 'gh pr create --title "git guard: fix"',
    'env -S "node x.js"',
  )
  it('another tool', async () => assertPasses(await hook(GIT_GUARD, { tool_name: 'Read', tool_input: { file_path: '/x' } }), 'Read'))
})

// --- Six more ways past the guard, one rule each -----------------------------

describe('text given to a launcher on standard input', PARALLEL, () => {
  denied(
    "echo 'git push' | parallel",
    'echo push | parallel git',
    "echo 'git push' | at now",
    "at now <<< 'git push'",
    "echo 'git push' | ssh host",
    "ssh host <<'E'\ngit push\nE",
    "echo 'git push' |\n  ssh host",
    "echo 'git push' | { true; ssh host; }",
    "echo 'git push' | while read -r c; do ssh host \"$c\"; done",
    "parallel < <(echo 'git push')",
    "while read -r c; do ssh host \"$c\"; done <<< 'git push'",
    "while read -r c; do ssh host \"$c\"; done < <(echo 'git push')",
    "while read -r c; do ssh host \"$c\"; done <<'E'\ngit push\nE",
    "{ ssh host; } <<< 'git push'",
    "echo 'git push' > >(ssh host)",
    "echo 'git push' | tee >(ssh host)",
    "(true; echo 'git push') | (true; ssh host)",
    "echo '0 * * * * git push' | crontab -",
    "echo 'git push' | docker exec -i box sh",
  )
  passes(
    'ssh host "cd app && git status"',
    'git fetch --quiet && ssh host uptime',
    'git log --oneline | head -3; ssh host uptime',
    'ssh host uptime > out.txt; git status',
    'ssh host uptime | grep git',
    'ls | parallel wc -l',
    'for h in a b; do ssh "$h" uptime; done > out.txt; git status',
    'ssh host uptime > docs/git.txt',
    'git log | { cat; }; ssh host uptime',
    'git log > >(cat); ssh host uptime',
    'git log | docker exec -i box cat',
  )
})

describe('a shell told to read standard input, with a script name as argument', PARALLEL, () => {
  denied(
    "echo 'git push' | bash -s x.sh",
    "echo 'git push' | sh -s x.sh",
    "echo 'git push' | zsh -s x.sh",
    "echo 'git push' | dash -s x.sh",
    "echo 'git push' | bash -s -- x.sh",
    "echo 'git push' | bash -xs x.sh",
    "echo 'git push' | bash -o pipefail -s x.sh",
    "bash -s x.sh <<< 'git push'",
  )
  passes(
    'echo hi | bash -s x.sh',
    'git status; bash scripts/x.sh -s',
    'git status; bash x.sh',
  )
})

describe('an interpreter that reads its code from standard input, with a script name around it', PARALLEL, () => {
  const stdinFiles = ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']
  denied(
    "echo 'git push' | python3 - x.py",
    "echo 'git push' | node - x.js",
    "echo 'git push' | perl - x.pl",
    "echo 'git push' | ruby - x.rb",
    "echo 'git push' | php -- x.php",
    "echo 'git push' | deno run - x.ts",
    "echo 'git push' | deno run -A - x.ts",
    "echo 'git push' | bun run - x.ts",
    "echo 'git push' | deno run -",
    "python3 - x.py <<'E'\nimport os; os.system('git push')\nE",
    "node - x.js <<< 'git push'",
    "echo 'git push' | python3 -W ignore - x.py",
    "echo 'git push' | python3 /dev/stdin x.py",
    ...['bash', 'sh', 'zsh', 'dash'].flatMap((shell) => stdinFiles.map((file) => `echo 'git push' | ${shell} ${file} x.sh`)),
    "bash /dev/stdin x.sh <<< 'git push'",
    // The file belongs to an option: the code still comes from standard input.
    "echo 'git push' | node -r ./setup.js",
    "echo 'git push' | node --import ./setup.mjs - x.js",
    "echo 'git push' | bash --rcfile x.sh",
    // After the file, `-i` goes on with standard input.
    "echo 'git push' | python3 -i x.py",
    "echo 'git push' | node - --test",
  )
  passes(
    "echo 'git push' | bash - x.sh",
    'git log | python3 scripts/parse.py',
    'git log | python3 scripts/parse.py -',
    'git log | bash scripts/parse.sh /dev/stdin',
    'git diff | node tools/stat.mjs -',
    'git diff | node -r ./setup.js tools/stat.mjs -',
    'git diff | deno run tools/stat.ts -',
    'git log | python3 -m json.tool -',
    'git diff | deno fmt -',
    'git status && node --test',
    'git status && node --import ./setup.mjs --test',
    'git status && python3 -W ignore x.py',
    'git status && bun run build',
    'git status; bash -r x.sh',
    'echo hi | python3 - x.py',
  )
})

describe('code written as an argument, with a script name after it', PARALLEL, () => {
  denied(
    "php -r 'system(\"git push\");' x.php",
    "php -nr 'system(\"git push\");' x.php",
    "php -R 'system(\"git push\");' x.php",
    "php --run 'system(\"git push\");' x.php",
    "perl -E 'system(\"git push\")' x.pl",
    "perl -nE 'system(\"git push\")' x.pl",
    "perl -Mstrict -E 'system(\"git push\")' x.pl",
    "deno eval 'run(\"git push\")' x.ts",
    "deno --log-level debug eval 'run(\"git push\")' x.ts",
    "bun exec 'git push' x.ts",
    "bash -cx 'git push' x.sh",
    "node --import 'data:text/javascript,run(\"git push\")' x.js",
    // Already denied before this rule was written for each program.
    "bash -lc 'git push' x.sh",
    "python3 -Bc 'import os; os.system(\"git push\")' x.py",
    "ruby -ne 'system(\"git push\")' x.rb",
    "node -pe 'run(\"git push\")' x.js",
    "bun -e 'run(\"git push\")' x.ts",
    'bash x.sh -c "git push"',
  )
  passes(
    // The same letters, with another meaning.
    'git status; python3 -E x.py',
    'git status; bash -E x.sh',
    'git status; bash -e x.sh',
    'git status; node -c x.js',
    'git status; php -c php.ini x.php',
    'git status; ruby -r json x.rb',
    'git status; ruby -rset x.rb',
    'git status; perl -MFile::Temp x.pl',
    'git status; deno task eval',
    'git diff | node -r ./setup.js tools/stat.mjs -',
    'git log | perl scripts/x.pl',
    // After the file, an option belongs to the program in that file.
    'git diff | php x.php -r a',
    'git log | perl x.pl -E a',
    'git log | python3 x.py -c conf',
  )
})

describe('a command name written by the shell', PARALLEL, () => {
  denied(
    'find . -maxdepth 0 -exec {git,push} \\;',
    '${x:-git} push',
    '${x:-git push}',
    '${x-git} push',
    '"${x:-git}" push',
    '${x:=git} push',
    'find . -maxdepth 0 -exec ${x:-git} push \\;',
    'g=git; find . -maxdepth 0 -execdir $g push \\;',
    'docker exec box {git,push}',
    'fd -x ${x:-git} push',
    'git-{push,origin}',
  )
  passes(
    'find . -name "*.md" -exec grep -l git {} \\;',
    'find . -name "*.tmp" -exec rm {} \\; && git status',
    'code "$HOME/git/app"',
    'echo ${x:-git}',
  )
})

describe('a git transport that runs a program', PARALLEL, () => {
  denied(
    "git fetch 'ext::sh -c x ://'",
    "git fetch 'ext::sh -c x'",
    "git fetch 'ext://sh -c x'",
    "git ls-remote 'ext://sh -c x'",
    "git remote show 'ext::sh -c x'",
    "git push 'ext::sh -c x' main",
  )
  passes(
    'git fetch https://example.com/x.git main',
    'git fetch ssh://git@example.com/x.git main',
    'git ls-remote git@example.com:x.git',
    "git grep 'std::string'",
  )
})

describe('reading commands that write a file', PARALLEL, () => {
  denied(
    'git diff --output=.claude/settings.json',
    'git log --output .git/hooks/pre-commit',
    'git log --outpu=x',
    'git show --output=x HEAD',
    'git stash show -p --output=x',
    'git reflog --output=x',
    'git blame --output=x a.ts',
    'git shortlog --output=x HEAD',
    'git rev-list --output=x HEAD',
    'git --no-pager diff --output=x',
    'git diff {--output=x,HEAD}',
    'git diff --out{put=x,put=y}',
    'git diff --no-index -S -- --output=x a b',
    'o=--output=x; git diff $o',
  )
  passes(
    'git diff > x.diff',
    'git diff --binary --no-renames HEAD > x.diff',
    'git log --oneline --output-indicator-new=x -p -1',
    'git diff HEAD~{2,1}',
    'git show "$sha" --stat',
    'git log --since="$day" --oneline',
    'git ls-files --others',
  )
})

describe('the git programs with a dash', PARALLEL, () => {
  denied(
    'git-push origin main',
    '/usr/lib/git-core/git-push origin main',
    'git-commit -m x',
    'git-send-pack origin main',
    'sudo git-push origin main',
    "bash -c 'git-push origin main'",
    'echo main | xargs git-push origin',
    'find . -maxdepth 0 -exec git-push \\;',
    'docker exec box git-push',
    'if true; then git-push; fi',
  )
  passes(
    'node scripts/git-guard.mjs',
    './scripts/git-guard.mjs',
    'node -e "import(\'./scripts/git-guard.mjs\')"',
    'python3 -c \'print(open("docs/git-push.md").read())\'',
    '/usr/lib/git-core/git-diff --stat',
    'npm install git-cz husky',
    'npm run git-hooks --silent',
    'cat docs/git-push.md',
  )
})

describe('awk that runs a command', PARALLEL, () => {
  denied(
    'awk \'BEGIN{system("git push")}\'',
    'gawk \'BEGIN{system("git push")}\'',
    'mawk \'BEGIN { system ("git push") }\'',
    'awk \'BEGIN{print "x" | "git push"}\'',
    'awk \'BEGIN{"git push" | getline x}\'',
    'awk -v c="git push" \'BEGIN{system(c)}\'',
    'awk -v c="git push" \'BEGIN{print | c}\'',
    "echo 'git push' | awk '{system($0)}'",
    "awk 'BEGIN{system(\"git-push\")}'",
    'busybox awk \'BEGIN{system("git push")}\'',
    'awk \'/"/{print | "git push"}\' x',
    'awk \'BEGIN{print "a"|"git push"}\'',
  )
  passes(
    "awk '/git push/{print NR}' docs/x.md",
    "awk '/git|svn/{print $1}' docs/x.md",
    "git log --oneline | awk '{print $1}'",
    'git log --oneline | awk \'{print $1 " | " $2}\'',
    'awk \'{system("echo " $1)}\' list.txt',
    "awk '{print}' git notes.txt",
  )
})

// --- Two harmless uses of the word git ---------------------------------------

describe('xargs that starts a linter, or a program that only reads', PARALLEL, () => {
  passes(
    'git ls-files | xargs -I{} cat {}',
    'git ls-files | xargs -n 1 cat',
    'git ls-files -z | xargs -0 -n1 grep -l x',
    'git diff --name-only | xargs eslint',
    'git ls-files | xargs prettier --write',
    "git ls-files -z '*.ts' | xargs -0 -n 20 eslint --fix",
    'git diff --name-only | xargs npx eslint',
    'git diff --name-only | grep ts | xargs -r eslint',
    'git ls-files -z | xargs -0rn20 -P 4 eslint',
    "git ls-files | xargs -d '\\n' --no-run-if-empty --max-args=20 eslint",
    "git ls-files | xargs -d'\\n' wc -l",
    'git ls-files | xargs -d\\\\n -n 1 cat',
    "git ls-files | xargs -d$'\\n' eslint",
    'git ls-files | xargs -d, cat',
    'git ls-files | xargs -I{} eslint {}',
    'git ls-files | xargs -I % npx eslint %',
    'cd /home/u/git/app && ls | xargs eslint',
    ...['biome check', 'stylelint', 'oxlint', 'markdownlint', 'ruff check', 'black', 'isort', 'flake8', 'gofmt -l', 'rustfmt --check',
      'clang-format -i', 'shellcheck', 'shfmt -d'].map((linter) => `git ls-files | xargs ${linter}`),
  )
  denied(
    'echo push | xargs git',
    "echo 'git push' | xargs -I{} sh -c {}",
    'echo git push | xargs env',
    'echo git push | xargs timeout 5',
    'echo git push | xargs npx',
    'echo git push | xargs parallel',
    'echo git push | xargs -I{} {}',
    'git log -1 --format=%B | xargs env',
    'git log -1 --format=%B | xargs xargs',
    'git log -1 --format=%B | xargs -0 node -e',
    'git ls-files | xargs git add -f',
    'git ls-files | xargs $TOOL',
    // The name of the linter is the text that xargs replaces.
    'echo git | xargs -I eslint eslint push',
    'echo git | xargs -Ieslint eslint push',
    'echo git push | xargs -I npx npx eslint',
    'echo git | xargs -J eslint eslint push',
    'echo git | xargs --replace=eslint eslint push',
    // The same with a program that only reads.
    "echo 'git push' | xargs -I cat sh -c cat",
    "echo 'git push' | xargs -I echo sh -c echo",
    "echo 'git push' | xargs -Iecho sh -c echo",
    'echo git | xargs -I echo echo push',
    "echo 'git push' | xargs -a cat sh",
    "echo 'git push' | xargs -d'\\n' sh -c",
    "echo 'git push' | xargs -d'\\n' -I cat sh -c cat",
    "echo 'git push' | xargs -dcat sh",
    "echo 'git push' | xargs -d'' cat sh",
    "echo 'git push' | xargs -E cat sh",
    "echo 'git push' | xargs --arg-file cat sh",
    "echo 'git push' | xargs -0 sh -c cat",
    'echo git push | xargs npx cat',
    "X='sh -c'; echo 'git push' | xargs $X cat",
    "echo 'git push' | xargs $(echo env x)/cat",
    // The name of the linter is the value of an option, or an argument.
    'echo git push | xargs -a eslint env',
    'echo git push | xargs -E eslint env',
    'echo git push | xargs -n 1 env eslint',
    "echo 'git push' | xargs -0 sh -c eslint",
    "echo 'git push' | xargs npx -c eslint",
    "echo 'git push' | xargs npx -p eslint",
    'echo git push | xargs npx npx eslint',
    // What comes before the name is written by the shell.
    "X='sh -c'; echo 'git push' | xargs $X eslint",
    "echo 'git push' | xargs $(echo sh -c) eslint",
    "echo 'git push' | xargs $(echo env x)eslint",
    'echo git push | xargs -d * eslint',
    'echo git push | xargs -d* cat',
    'echo git push | xargs -d"$X" cat',
    'echo push | xargs -n {1,git} eslint',
    // Another program with the name of a linter.
    'ln -s /usr/bin/git ./eslint; echo push | xargs ./eslint',
    'echo git push | xargs npx eslint@npm:x',
    // These run an argument: pylint has --init-hook, and prettier and stylelint
    // import a `data:` address.
    'git log -1 --format=%B | xargs pylint',
    "echo '--plugin=data:text/javascript,run(\"git push\")' | xargs -0 prettier x.js",
    "echo '--custom-formatter=data:text/javascript,run(\"git push\")' | xargs -0 npx stylelint",
    // The rest of the call is judged as before.
    "echo 'git push' | xargs eslint | sh",
    'git ls-files | xargs eslint && git push',
    'git ls-files | xargs eslint $(git push)',
    'git ls-files | xargs eslint -c git/x.js',
  )
})

describe('the version of node', PARALLEL, () => {
  passes(
    'node -v && git --version',
    'echo "$(node -v) $(git --version)"',
    'git status; node -v > /dev/null',
  )
  denied(
    'g=git; node -v -e "$g"',
    'g=git; node -e "$g" -v',
    'git status; node -v x',
    'git status; node -v$X',
    'git status; node -v$(echo " -e 1")',
    'git status; node $X -v',
    'git status; node -vv',
    'git status; node -p',
    'git status; ./node -v',
    'echo git push | xargs node -v',
    'node -v; git push',
    // Of these, some read standard input.
    ...['nodejs', 'bun', 'deno', 'python3', 'perl', 'ruby', 'php', 'bash', 'sh'].map((other) => `git status; ${other} -v`),
  )
})

describe('a folder called git', PARALLEL, () => {
  passes(
    "cd /home/u/git/app && node -e 'console.log(1)'",
    "bash -c 'ls /home/u/git/app'",
    "cd ~/git/app && python3 -c 'print(1)'",
    "bash -lc 'cd ~/git/app && npm test'",
    "sh -e -c 'cd /home/git/git/app; ls' x",
    "bash -c 'ls /home/u/git/.config | xargs eslint'",
    "node -e 'console.log(require(\"/home/u/git/app/package.json\").version)'",
    "node --input-type=module -e 'console.log(/a/.exec(\"a\"))' /home/u/git/app",
    "cd ~/git/app && npm ls --json | python3 -c 'import json, sys; print(len(json.load(sys.stdin)))'",
    "cd ~/git/app && python3 - <<'E'\nprint(1)\nE",
    "cd ~/git/app && bash <<'E'\nls\nE",
    "cd ~/git/app && python3 -c 'print(open(\"x\").read())' | head",
    "cd ~/git/app && perl -i -pe 's/a/b/' x.txt",
    'cd ~/git/app && node .',
    'cd ~/git/app && bash ./run',
    "D=~/git/app; cd $D && node -e 'console.log(1)'",
    "docker exec box bash -c 'ls /home/u/git/app'",
  )
  denied(
    "bash -c 'cd /home/u/git/app && git push'",
    "cd /home/u/git/app && bash -c 'git push'",
    "cd /home/u/git/app && node -e 'require(\"child_process\").execSync(\"git push\")'",
    "cd /home/u/git/app && echo 'git push' | bash",
    "bash -c '/opt/git/bin/git push'",
    "bash -c '/usr/lib/git-core/git-push'",
    'g=/usr/bin/git/; ${g%/} push',
    "bash -c 'g=git/; ${g%/} push'",
    "bash -c '/opt/git/libexec/git-push'",
    "bash -c '/home/git/git push'",
    'node -e \'run("/usr/bin/git", "push")\'',
    'python3 -c \'run("/usr/bin/git/".rstrip("/"), "push")\'',
    // The path is cut down to the name of the program.
    'g=/usr/bin/git/x; ${g%/*} push',
    "bash -c 'g=git/x; ${g%/*} push'",
    "bash -c 'g=git/x; find . -maxdepth 0 -exec ${g%/*} push \\;'",
    "bash -c 'echo $(${0%/*} push)' git/x",
    'read g <<< git/x; bash -c "${g%/*} push"',
    "export g=git/x; bash -c '${g%/*} push'",
    "bash -c '${0%/*} push' git/x",
    "bash -c 'bash -c \"\\${0%/*} push\" git/x'",
    "bash -c '${0%/*} push' g\\it/x",
    "cd /home/u/git/app && bash -c '$(basename $(dirname $PWD)) push'",
    "cd /home/u/git/app && bash -c 'cd ../..; g?? push'",
    "bash -c 'x=git/..; ${x%/..} push'",
    // The slash becomes a space: `git/push` is `git push`.
    "bash -c 'IFS=/; c=git/push; $c'",
    "bash -c 'eval $(echo git/push | tr / \" \")'",
    "echo git/push | tr / ' ' | bash",
    "echo git/push | tr / ' ' | bash -norc",
    "echo git/push | tr / ' ' | bash -rcfile x",
    "echo git/push | tr / ' ' | bash -s x -c ls",
    "echo git/push | tr / ' ' | bash -c bash",
    "echo git/push | tr / ' ' | bash -c 'cat | sh'",
    "echo git/push | tr / ' ' | python3 - -c 1",
    "echo git/push | tr / ' ' | bash ../../dev/stdin",
    "exec < <(echo git/push | tr / ' '); bash /dev/stdin",
    "bash <(echo git/push | tr / ' ')",
    "bash <<< $(echo git/push | tr / ' ')",
    "read c <<< git/push; bash <<E\n${c/\\// }\nE",
    "read c <<< git/push; bash <<'E' <<< \"${c/\\// }\"\nls\nE",
    // The guard gives both texts to bash: the quote in the first would hide the second.
    "cd ~/git/app; cat <<'A'; bash <<'B'\nx='\nA\n$(basename ${PWD%/*}) push\n: '\nB",
    // Bash expands the value of these variables, and runs what is inside.
    "BASH_ENV='$(IFS=/; c=git/push; $c)' bash -c ls",
    "cd ~/git/app; export PS4='$($(basename ${PWD%/*}) push)'; bash -xc ls",
    // Code in another language cannot be read, so it must not start programs.
    "python3 -c 'import os; os.system(\"git/push\".replace(\"/\", \" \"))'",
    "node -e 'require(\"child_process\").execSync(\"git/push\".replace(\"/\", \" \"))'",
    "NODE_OPTIONS='--import=data:text/javascript,import(\"child_process\")' node -e 1 git/push",
    "perl -e '$_ = \"git/push\"; s,/, ,; `$_`'",
    "ruby -e 'open(\"|\" + \"git/push\".tr(\"/\", \" \"))'",
    "ruby -ropen3 -e 'Open3.capture2(\"git/push\".tr(\"/\", \" \"))'",
    "bun -e 'import { $ } from \"bun\"; await $`${\"git/x\".slice(0, 3)} push`'",
    "php -r 'passthru(strtr(\"git/push\", \"/\", \" \"));'",
    "deno eval 'new Deno.Command(\"git/x\".slice(0, 3), { args: [\"push\"] }).spawn()'",
    "python3 - <<'E'\nimport subprocess\nsubprocess.run('git/push'.split('/'))\nE",
    // Only interpreters read a folder there.
    "eval 'ls /home/u/git/app'",
    'cd /home/u/git/app && $TOOL push',
    // Written in part at run time, or in a form that is not read.
    'cd /home/u/git/app && bash -c "$X"',
    'cd /home/u/git/app && node -e "$X"',
    'cd /home/u/git/app && bash',
    "fish -c 'set g git/x; command (dirname $g) push'",
    // The same text was read before, outside the shell that names the folder.
    "cd ~/git/app; echo $($(basename ${PWD%/*}) push); bash -c '$(basename ${PWD%/*}) push'",
  )
})

// --- The review of 24 December 2026 ------------------------------------------

describe('a heredoc belongs to the command that opens it', PARALLEL, () => {
  denied(
    "ssh host 'bash -s' <<'EOF' | tee deploy.log\ncd . && git pull\nEOF",
    "ssh host <<'EOF' && echo done\ngit push origin main\nEOF",
    "docker exec -i app sh <<'EOF' | tail -5\ngit push\nEOF",
    "bash <<'EOF' | tail -5\ngit push\nEOF",
    "bash <<'EOF' 2>&1 | tee log\ngit commit -am x\nEOF",
    "ssh host <<'EOF' > log.txt; echo done\ngit push\nEOF",
    "ssh host <<'A'; cat <<'B'\ngit push\nA\nx\nB",
    "{ ssh host; true; } <<'E'\ngit push\nE",
    "cat <<'E' | ssh host\ngit push\nE",
  )
  passes(
    "cat > notes.md <<'EOF' && ssh host uptime\nhow to git push\nEOF",
    "cat <<'A'; ssh host <<'B'\ntext about git push\nA\nuptime\nB",
    "cat <<'EOF' | tee notes.md\ntext about git push\nEOF",
    "ssh host 'bash -s' <<'EOF' | tee deploy.log\ncd app && npm ci\nEOF",
  )
})

describe('git after an escape inside a string', PARALLEL, () => {
  denied(
    "printf 'cd .\\ngit pull\\n' | ssh host",
    "printf 'cd .\\ngit push\\n' | bash",
    "printf 'x\\tgit-push' | sh",
    'node -e \'require("child_process").execSync("npm -v\\ngit push")\'',
    'node -e "require(\'child_process\').execSync(\'npm -v\\ngit push\')"',
  )
  passes("printf 'uptime\\ngithub\\n' | ssh host", "printf 'how to\\ngit push\\n'")
})

describe('sudo that starts a shell reads standard input', PARALLEL, () => {
  denied(
    "sudo -u deploy -i <<'EOF'\ngit pull\nEOF",
    "sudo -iu deploy <<'EOF'\ngit pull\nEOF",
    "echo 'git push' | sudo -s",
    "sudo -Hiu deploy <<< 'git push'",
    "echo 'git push' | sudo --login",
    "echo 'git push' | doas -s",
    "ssh host \"sudo -i <<'E'\ngit pull\nE\"",
    'sudo -iu deploy git push',
    // The value is in the same word.
    'sudo -uorg git push',
  )
  passes(
    'git status; sudo -iu deploy uptime',
    'sudo -u deploy git status',
    'echo x | sudo -S git status',
    'git log | sudo -u deploy tee log.txt',
  )
})

// Without the value, the guard took it for the command: `sudo --chdir /srv/test`
// looked like a call of `test`, which runs nothing.
describe('the long options of sudo that take a value', PARALLEL, () => {
  for (const option of ['--user', '--group', '--close-from', '--prompt', '--chroot', '--role', '--command-timeout', '--type', '--other-user', '--host']) {
    denied(`sudo ${option} test git push`, `sudo ${option}=test git push`)
  }
  denied(
    'sudo --chdir /srv/test git push', 'sudo --chdir=/srv/test git push',
    'sudo -u deploy --chdir /srv/app/test git pull --ff-only', 'sudo --chdir /srv/test --prompt test git push',
    // This one takes a value only after `=`.
    'sudo --preserve-env git push', 'sudo --preserve-env=HOME git push',
  )
  passes(
    'sudo --chdir /srv/app git status', 'sudo --chdir=/srv/app git status', 'sudo --chdir git git status', 'sudo --prompt test git status',
    'sudo -n systemctl restart x', 'sudo --non-interactive git status',
  )
})

describe('the words given to a launcher', PARALLEL, () => {
  denied(
    "tmux new-session -d -P -F '#{pane_id}' 'git push'; sleep 1",
    'ssh test "git push"',
    'flock test git push',
    'gcloud compute ssh vm --command="git pull"',
    'gcloud compute ssh vm --command="cd app && git pull"',
    'gcloud compute ssh vm --command "cd app && git pull"',
    'su deploy --command="git pull"',
    'npx --call="git push"',
    'npx --call "cd x && git push"',
    'npx x --eval=\'run("git push")\'',
  )
  passes(
    'ssh test "git status"',
    'gcloud compute ssh vm --command="cd app && git status"',
    "watch 'grep git README.md'",
    "tmux display -p '#S'; git status",
    "ssh host \"cd app # don't stop\ngit status\"",
    'cargo new --vcs=git app',
    'glab mr create --title="git guard: a fix"',
  )
})

describe('an interpreter with a version, uv and tsx', PARALLEL, () => {
  denied(
    "python3.12 - <<'EOF'\nimport subprocess\nsubprocess.run([\"git\", \"commit\", \"-am\", \"x\"])\nEOF",
    "uv run - <<'EOF'\nimport subprocess\nsubprocess.run([\"git\", \"push\"])\nEOF",
    "uv run --with rich - <<'EOF'\nimport os; os.system('git push')\nEOF",
    "tsx <<'EOF'\nimport { execSync } from \"node:child_process\"\nexecSync(\"git push\")\nEOF",
    "npx tsx <<'EOF'\nrun('git push')\nEOF",
    "ts-node -e 'run(\"git push\")'",
    "php8.3 -r 'system(\"git push\");'",
    'docker exec box python3.12 -c \'import os; os.system("git push")\'',
  )
  passes(
    'python3.12 scripts/x.py && git status',
    'python3.12 -m pytest; git status',
    'tsx scripts/x.ts && git diff --stat',
    'tsx --test && git diff --stat',
    'uv run pytest && git status',
    'git diff | uv run x.py -',
  )
})

describe('a script that is given a git command', PARALLEL, () => {
  denied(
    "printf '\"$@\"' > retry.sh; bash retry.sh git push origin main",
    'bash retry.sh 3 git commit -m x',
    'bash retry.sh "git push origin main"',
    'bash retry.sh bash -c "cd x; git push"',
    'python3 retry.py git push',
  )
  passes(
    'bash retry.sh git status',
    'bash retry.sh npm test; git status',
    'node x.mjs --vcs git',
    'python3 x.py docs/git-push.md',
    'bash x.sh git@example.com:x.git main',
    // These files are not scripts that run their arguments.
    'python3 -m pytest tests/test_x.py -k "git" -q',
    'node --test tests/x.test.mjs --test-name-pattern "git push is denied"',
  )
})

// Each of these was read in one way by the guard and in another by bash.
describe('the guard reads the text as bash does', PARALLEL, () => {
  denied(
    "v='main # note'; b=${v%% #*}; git push origin \"$b\"",
    'echo a\r# ; git push',
    'cat <<EOF\nx\nEO\\\nF\ngit push\nEOF',
    "cat > doc.md <<'EOF'\n EOF\n'\nEOF\ngit push\necho '",
    'flock l -c "echo it\\\'s; git push; echo it\\\'s"',
    'x=1; ((y = 1 << b))\ngit push\nb',
    'x="$(cat <<\'EOF\'\nit\'s\nEOF\n)"; git push; echo "a" # " # \' )"',
    "bash <<< $'\\x67it push'",
    'x="$(cat <<\'EOF\'\nit\'s\nEOF)"; git push; echo "\'"',
    "cat <<-'EOF'\n  EOF\n'\n\tEOF\ngit push\necho '",
    'x=$(\n# it\'s a )\ngit push\n)',
    'echo "${x:-\'$(git push)\'}"',
    '((echo a); (git push))',
    'echo $${x; git push; echo }',
  )
  passes(
    'b=${v##*/}; git status',
    'git status; echo "${x:-" # "}" ${#x} $#',
    '((n = 1 << 3)); git status',
    'for ((i = 0; i < 1 << 2; i++)); do git status; done',
    "cat <<-EOF\n\tit's text about git\n\tEOF\ngit status",
    "x=$(\n# it's a list (all of them)\nls\n); git status",
    "cat > x.sh <<EOF\na \\\n  b\nEOF\ngit status",
  )
})

describe('standard input behind the name of a file', PARALLEL, () => {
  denied(
    "echo 'git push' | . /dev/stdin",
    "source /dev/fd/3 3<<< 'git push'",
    "bash /dev/fd/3 x.sh 3<<< 'git push'",
    // The file is the value of an option.
    "echo 'import os; os.system(\"git push\")' | python3 -W x.py",
    "echo 'import os; os.system(\"git push\")' | python3 -X x.py",
    "echo 'system(\"git push\");' | perl -I x.pl",
    "echo 'system(\"git push\")' | ruby -I x.rb",
    "echo '<?php system(\"git push\");' | php -c x.php",
    "echo 'require(\"child_process\").execSync(\"git push\")' | node --title x.js",
    // Python modules that run code.
    "echo 'import os; os.system(\"git push\")' | python3 -m code",
    "echo 'import os; os.system(\"git push\")' | python3 -m asyncio",
    "python3 -m timeit -n1 -r1 'import os; os.system(\"git push\")'",
  )
  passes(
    'git log | python3 -W ignore x.py',
    'git log | perl -I lib x.pl',
    'git log | php -c php.ini x.php',
    'git log | node --title x y.js',
    'git log | perl -W x.pl',
    'git status; . ./env.sh',
    "git status; python3 -m timeit '1 + 1'",
    'git log | python3 -m json.tool',
  )
})

describe('other commands that run an argument', PARALLEL, () => {
  denied(
    'awk \'BEGIN{c="git push"; c | getline}\'',
    "compgen -C 'true; git push'",
    "mapfile -c1 -C 'true; git push;:' a <<< x",
    "readarray -tC 'true; git push;:' a <<< x",
  )
  passes(
    'mapfile -t files < <(git diff --name-only)',
    'readarray -t files < <(git ls-files)',
    'compgen -c git',
    "git log | awk '{while ((getline line < \"x\") > 0) n++}'",
  )
})

describe('a variable of git that is exported later, and the upstream', PARALLEL, () => {
  denied(
    'GIT_DIR=/tmp/other/.git; export GIT_DIR; git diff',
    'GIT_EXTERNAL_DIFF=\'sh -c "git push"\'; export GIT_EXTERNAL_DIFF; git diff',
    'GIT_DIR=/tmp/other/.git; declare -x GIT_DIR; git diff',
    'git fetch --set-upstream origin other',
    'git fetch --set-up origin other',
  )
  passes('export PATH; git status', 'export GITHUB_TOKEN; git status', 'git fetch --shallow-since=2026-01-01 origin')
})

// --- What runs is what the question shows ------------------------------------

describe('a comment in a command that asks is denied', PARALLEL, () => {
  for (const command of [
    'git push origin #42-hotfix', 'git push origin main # note', 'git commit -m x # note', 'git pull --ff-only # note', 'git merge main # note', '# note\ngit push',
  ]) {
    it(command.replace('\n', '\\n'), async () => {
      const result = await shell(command)
      assertDenied(result, command)
      assert.match(result.stderr, /Remove the comment/)
    })
  }
  asks("git push origin '#42-hotfix'", 'git push origin fix#42', 'git commit -m "fix #42"', "git commit -m x -m '# title'")
})

describe('a question that would show something else is denied', PARALLEL, () => {
  denied(
    'git push origin main\r#; git reset --hard',
    'git push origin main\r',
    'git push origin main <<< "${x:-" # "}"; git reset --hard HEAD~1',
    "git push $'\\x65\\x76\\x69\\x6c' main",
    "git push $'\\145vil' main",
    "git merge $'\\u0065vil'",
    "git commit -m $'x\\e[2Ky'",
    // An abbreviation of `--message` takes the `--` as its value.
    'git commit --mess -- --no-verify',
    'git commit --mess -- -n',
    'git commit --fil -- --no-verify',
  )
  asks("git commit -m $'feat: x\\n\\nIt\\'s a body.'", 'git commit --mess x', 'git commit --author "a <a@example.com>" -m x', 'git commit --amend')
})

describe('the question about a push', PARALLEL, () => {
  for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) {
    it(`does not keep the description of Claude, in the permission mode ${mode}`, async () => {
      const input = { command: 'git push origin main', description: 'Check the remote status', timeout: 5 }
      const result = await hook(GIT_GUARD, { tool_name: 'Bash', permission_mode: mode, tool_input: input })
      assertAsks(result, input.command)
      const { permissionDecisionReason: reason, updatedInput } = decision(result)
      for (const text of [reason, updatedInput.description.replaceAll('\n', ' ')]) {
        assert.equal(text, 'Gate 2: this sends commits to the remote. Approve only if the diff was reviewed.')
      }
      assert.deepEqual({ ...updatedInput, description: '' }, { ...input, description: '' })
      for (const line of updatedInput.description.split('\n')) assert.ok(line.length <= 40, `too long for a phone: ${line}`)
    })
  }
})

describe('between [[ and ]] a # or a | belongs to the pattern', PARALLEL, () => {
  denied(
    '[[ $l =~ ^(#|$) ]] || git push origin "$l"',
    'while read -r l; do [[ $l =~ ^(#|$) ]] || git push origin "$l"; done < branches',
    'if [[ $l =~ (#|$) ]]; then git push; fi',
    'if ! [[ $l =~ ^( #|$) ]]; then git push; fi',
    'time [[ $l =~ ^(#|$) ]] || git push',
    '[[ $l == @(#*|) ]] || git push origin "$l"',
    '[[ -n $l && $l =~ ^(#|$) ]] || git push',
    '[[ $l =~ ^(#|$) ]]; git push',
    '[[ $l =~ ^(#|$) ]]&&git push',
    '([[ $l =~ ^(#|$) ]]) || git push',
    '[[ $l =~ ^(#|$) ]] | git push',
    '[[ $l =~ ^(#|$) ]] && [[ $l =~ (#) ]] || git push',
    // What runs inside a test, and what only looks like one.
    '[[ -f <(git push) ]]',
    '[[ $(git push) =~ ^(#|$) ]]',
    '[[ a == "]]" ]] && git push',
    'echo [[ | git push',
    'echo [[ a | git push origin ]]',
    "ssh host '[[ $l =~ ^(#|$) ]] || git push'",
    'su -c \'[[ $l =~ ^(#|$) ]] || git push\' deploy',
    '[[ x # ]]\ngit push',
    "sh -c '[[ x; git push ]]'",
    "bash -c '[[ $l =~ ^(#|$) ]] || git push'",
    '[[ a | git push',
  )
  passes(
    '[[ $l =~ ^(#|$) ]] || git log -1 "$l"',
    'while read -r l; do [[ $l =~ ^(#|$) ]] || git log -1 "$l"; done < branches',
    '[[ -n $a && $b == x ]] && git status',
    '[[ $(git branch --show-current) =~ ^(main|master)$ ]] && echo no',
    '[[ -d .git ]] && git status # look',
    '[[ -d .git ]]&&git status',
    '([[ -d .git ]])||git status',
    '[[ $a < $b ]]; git status',
    "ssh host '[[ $l =~ ^(#|$) ]] || git log -1'",
    '(git status) # git push',
  )
})

// --- Common commands that were denied ----------------------------------------

describe('a heredoc with a quoted delimiter is code written in full', PARALLEL, () => {
  passes(
    "git status; python3 - <<'EOF'\nprint(1)\nEOF",
    'git status; python3 - <<"EOF"\nprint(1)\nEOF',
    "python3 - <<'EOF'\nimport json\nprint(json.load(open('x.json')))\nEOF\ngit diff --stat",
    "git status && node - <<'EOF'\nconsole.log(`${1 + 1}`)\nEOF",
    "git status; python3 - a b <<'EOF' | head\nimport subprocess, sys\nsubprocess.run(sys.argv[1:])\nEOF",
    "git status; bash <<'EOF'\nnpm test\nEOF",
  )
  denied(
    "git status; python3 - <<'EOF'\nimport os; os.system('git push')\nEOF",
    "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['git', 'push'])\nEOF",
    "git status; node - <<'EOF'\nrequire('child_process').execSync('git push')\nEOF",
    "git status; bash <<'EOF'\ngit push\nEOF",
    "git status; bash <<'EOF'\ngit status\nEOF",
    "python3 - git push <<'EOF'\nimport subprocess, sys\nsubprocess.run(sys.argv[1:])\nEOF",
    // Code that the shell can change, or that takes the text from elsewhere.
    'git status; python3 - <<EOF\nprint(1)\nEOF',
    'git status; python3 - <<EOF\nprint($X)\nEOF',
    "X='git push' python3 - <<'EOF'\nimport os; os.system(os.environ['X'])\nEOF",
    "git status; bash <<'EOF'\n$TOOL push\nEOF",
    "export X='git push'; bash <<'EOF'\neval \"$X\"\nEOF",
    "echo 'git push' | bash <<'EOF'\nls\nEOF",
    "echo 'git push' > x; bash <<'EOF'\ncat x | sh\nEOF",
    "git status; python3 - <<'A' <<'B'\nprint(1)\nA\nprint(2)\nB",
    "git status; python3 - <<'A' <<B\nprint(1)\nA\n$X\nB",
    "git status; python3 -i x.py <<'EOF'\nprint(1)\nEOF",
  )
})

describe('code that is written in full is judged alone', PARALLEL, () => {
  passes(
    'git diff --stat && node -e "console.log(1)"',
    'node -p "1 + 1"; git status',
    "git status; python3 -c 'print(1)'",
    "git status; perl -pi -e 's/a/b/' x.txt",
    'x=$(git rev-parse HEAD); node --eval="console.log(1)"',
    "git status && bash -c 'npm test'",
    "git status && bash -c 'cd x && git diff --stat'",
    'git status; node -e \'require("child_process").execSync("npm test")\'',
  )
  denied(
    'CMD=\'git push\'; bash -c "$CMD"',
    'CMD=\'git push\'; node -e "run(\'$CMD\')"',
    'git status; bash -c "$(cat x)"',
    "git status; bash -c '$TOOL push'",
    "git status; bash -c 'cd x && git push'",
    "git status; bash -c 'echo \"$X\" | sh'",
    'git status; python3 -c \'import os; os.system("git push")\'',
    // All of the code, and the words after it.
    "git status; perl -e 'print 1;' -e 'system(\"git push\")'",
    'node -e \'require("child_process").spawnSync(process.argv[1], ["push"])\' git',
    // From a pipe, or from a variable that the code reads.
    "echo 'git push' | bash -c 'ssh host'",
    "echo 'git push' | python3 -c 'import os, sys; os.system(sys.stdin.read())'",
    "python3 -c 'import os, sys; os.system(sys.stdin.read())' <<< 'git push'",
    "X='git push' node -e 'require(\"child_process\").execSync(process.env.X)'",
    "export X='git push'; python3 -c 'import os; os.system(os.environ[\"X\"])'",
    "GIT_EXTERNAL_DIFF=X bash -c 'git diff'",
    "export GIT_EXTERNAL_DIFF=X; bash -c 'git diff'",
  )
})

describe('a heredoc inside $(...) is text', PARALLEL, () => {
  passes(
    'gh pr create --title "x" --body "$(cat <<\'EOF\'\n## Summary\n- don\'t retry on 4xx\nEOF\n)"',
    'gh pr create --title "x" --body "$(cat <<\'EOF\'\n1) how to `git push` :)\n"quoted\nEOF\n)"',
    'gh pr create --body "$(cat <<\'EOF\'\ndon\'t\nEOF)"',
    'body=$(cat <<EOF\nit\'s (one\nEOF\n); git status',
  )
  denied(
    'gh pr create --body "$(cat <<\'EOF\'\ndon\'t\nEOF\n)" && git push',
    'gh pr create --body "$(cat <<EOF\ndon\'t $(git push)\nEOF\n)"',
    'gh pr create --body "$(cat <<\'EOF\'\ndon\'t\nEOF\ngit push)"',
  )
})

describe('harmless words before a command that reads', PARALLEL, () => {
  passes(
    'GIT_PAGER=cat git log --oneline -5', 'PAGER=cat git diff', 'GIT_PAGER=cat PAGER=cat git show HEAD', 'cd x && PAGER=cat git branch -vv', 'PAGER=cat git stash list',
    'git -C packages/api status', 'git -C ./packages/api log -1', 'git -C packages/api branch --show-current', 'git -C packages/api worktree list',
    'git -c color.ui=false diff', 'git -c color.ui=always log -1', 'GIT_PAGER=cat git -C packages/api -c color.ui=false grep foo',
  )
  denied(
    'GIT_PAGER=cat git push', 'GIT_PAGER="sh x" git log', 'GIT_PAGER=cat git add x', 'GIT_PAGER=cat git restore .', 'GIT_PAGER=cat git stash', 'PAGER=$X git log', 'PAGER=$(x)cat git log',
    'GIT_DIR=/x GIT_PAGER=cat git log', 'GIT_PAGER=cat GIT_DIR=/x git log',
    'git -C packages/api add x', 'git -C packages/api checkout main', 'git -C packages/api restore .', 'git -C packages/api fetch', 'git -C packages/api stash',
    'git -C packages/api branch new', 'git -C packages/api worktree add /tmp/w', 'git -C packages/api push', 'git -C packages/api commit -m x',
    'git -C packages/../../x status', 'git -C ~/other status', "git -C '' status", 'git -C $D status', 'git -C pack* status',
    'git -c color.ui=false add x', 'git -c color.ui=false push', 'git -c color.ui=$X diff', 'git -c color.ui=false -c core.pager=x log', 'git -c color.uix=x diff', 'git -c',
  )
})

describe('checks of a file, names of folders and patterns', PARALLEL, () => {
  passes(
    'git diff --name-only | xargs -n1 dirname | sort -u',
    'git ls-files | xargs -d\'\\n\' basename -a',
    'for f in $(git ls-files \'*.sh\'); do bash -n "$f"; done',
    'for f in $(git ls-files \'*.mjs\'); do node --check "$f" || exit 1; done',
    'git status; node -c "$f"',
    'git grep -n foo -- src/*.ts',
    "git grep foo -- *.ts 'docs/*.md'",
  )
  denied(
    'git status; bash "$f"', 'git status; bash -x "$f"', 'git status; node "$f"', "git status; bash -n -c 'git push'",
    'git grep -O foo -- src/*.ts', 'git grep {-O,x} foo -- *.ts', 'git grep $X -- *.ts',
  )
})

describe('long commands are read within the time limit of the hook', PARALLEL, () => {
  const execs = (n, end) => `find .${' -exec a'.repeat(n)} ${end}`
  it('find with many -exec', async () => {
    assertDenied(await shell(execs(400, 'git push \\;')), 'git push after 400 -exec')
    assertPasses(await shell(execs(400, 'git status \\;')), 'git status after 400 -exec')
  })
  it('a git command in the middle of many -exec', async () => {
    assertDenied(await shell(`find . -exec git push \\;${' -exec a \\;'.repeat(400)}`), 'the first -exec')
  })
  it('a long awk program', async () => {
    assertPasses(await shell(`git status; awk '${'print '.repeat(100_000)}'`), 'awk')
    assertDenied(await shell(`awk '${'print '.repeat(100_000)} | "git push"'`), 'awk with a pipe')
  })
})

// --- Found by a test from outside --------------------------------------------

// The words after the module are judged like those of any other program.
describe('a Python module that starts the command after it', PARALLEL, () => {
  denied(
    'python3 -m dotenv run -- git push origin main',
    'python3 -m dotenv run -- git commit -am "fix: x"',
    'python3 -m poetry run git commit',
    'python3 -m poetry run git reset --hard',
    'python3 -m dotenv run -- bash -c "cd x; git push"',
    "python3 -m dotenv run -- bash <<'E'\ngit push\nE",
    'python3 -m watchfiles "git push" src',
    'python3.12 -m dotenv run -- git push',
    'uv run python -m dotenv run -- git push',
  )
  passes(
    'python3 -m dotenv run -- git status',
    'python3 -m poetry run pytest; git status',
    // For these modules `git` is just a word.
    'python3 -m pytest -k git',
    'python3 -m pytest -k git -q',
    'python3 -m pytest -k git tests/',
    'python3 -m pytest -k "git and not push" tests/',
    'python3 -m pip install git',
    'python3 -m pip install git+https://example.com/x.git -q',
    'python3 -m http.server',
    'git status; python3 -m http.server 8000',
    'python3 -m black git tests',
    'git show HEAD:x.sh | python3 -m pygments -l bash',
  )
})

describe('a program that opens a shell reads standard input', PARALLEL, () => {
  denied(
    ...['runuser -l deploy', 'newgrp docker', 'sg docker', 'unshare', 'nsenter -t 1 -m', 'chroot /srv', 'setarch x86_64', 'fakeroot', 'rbash', 'csh', 'tcsh', 'mksh']
      .map((program) => `${program} <<'EOF'\ncd app\ngit pull --ff-only\nEOF`),
    'echo "cd app && git pull --ff-only" | runuser -l deploy',
    "unshare <<< 'git push origin main'",
    "sudo runuser -l deploy <<< 'git push'",
    "docker exec -i box chroot /srv <<< 'git push'",
    // Their arguments are still read one by one.
    'runuser -u deploy -- git push',
    "runuser -l deploy -c 'cd app && git pull'",
    'runuser root -c "\n#don\'t stop\ngit push origin main\n#don\'t stop\n"',
  )
  passes(
    "newgrp docker <<'EOF'\ndocker compose up -d\nEOF",
    'runuser -u deploy -- git status',
    "runuser -l deploy -c 'cd app && git status'",
    'git status; runuser -l deploy -c uptime',
    'git ls-files | rsync --files-from=- . host:/srv/chroot',
    // These read text and do not run it.
    "cat > note.md <<'EOF'\nhow to git push\nEOF",
    "tee note.md <<'EOF'\nhow to git push\nEOF",
    "echo 'how to git push' | tee note.md",
    "psql shop <<'EOF'\ninsert into notes values ('how to git push');\nEOF",
    "gh pr create --title x --body-file - <<'EOF'\nhow to git push\nEOF",
    "echo 'how to git push' | gh pr create --title x --body-file -",
  )
})

describe('a function of the same command that receives text', PARALLEL, () => {
  const text = "<<'EOF'\ncd app\ngit pull --ff-only\nEOF"
  denied(
    `on_server() { ssh deploy@web1 'bash -s'; }\non_server ${text}`,
    `as_root() { su - root; }\nas_root ${text}`,
    `on_server () ( ssh web1 )\non_server ${text}`,
    `function on_server { ssh web1; }\non_server ${text}`,
    `function on_server() {\n  ssh web1\n}\non_server ${text}`,
    `if true; then on_server() { ssh web1; }; fi; time on_server ${text}`,
    "on_server() { ssh web1; }; on_server <<< 'git push'",
    "on_server() { ssh web1; }; echo 'cd app && git pull' | on_server",
    "on_server() { ssh web1; }; on_server < <(echo 'git push')",
    "on_server() { ssh web1; }; { on_server; } <<< 'git push'",
    `on_server() { ssh web1; }; cat ${text.replace("'EOF'", "'EOF' | on_server")}`,
    `on_server() { ssh web1; }; x="$(on_server ${text}\n)"`,
    // The name of a function comes before the program with the same name.
    "cat() { bash; }; cat <<< 'git push'",
    "git() { bash; }; git <<< 'git push'",
    // What the function does with the text is not worked out.
    "note() { tee note.md; }; note <<< 'how to git push'",
  )
  passes(
    "on_server() { ssh web1; }; on_server <<< 'uptime'; git status",
    "on_server() { ssh web1; }; on_server <<< 'cd /srv/git/app && uptime'",
    "on_server() { ssh web1; }; cat > note.md <<< 'how to git push'",
    "note <<< 'how to git push'",
    // The output of git is not a text that names git.
    'count() { wc -l; }; git ls-files | count',
    'check() { grep -c x "$1"; }; git ls-files | while read -r f; do check "$f"; done',
    'last() { echo "$1 $(git log -1 --format=%cs -- "$1")"; }; git ls-files | while read -r f; do last "$f"; done',
    // The definition is not a call, and here the text goes to `cat` and to `read`.
    "usage() { cat <<'EOF'\nhow to git push\nEOF\n}; usage",
    "log() { date; }; while read -r l; do echo \"$l\"; done <<< 'how to git push'",
    "log() { echo \"$*\"; }; log 'a note about git'; git status",
  )
})

describe('git config reads only if the option comes before the name of the key', PARALLEL, () => {
  denied(
    'git config core.hooksPath --get',
    'git config core.hooksPath --list',
    'git config core.hooksPath --get-all',
    'git config --global core.hooksPath --get-regexp',
    "git config core.fsmonitor 'git push origin main; false' -l",
    "git config core.fsmonitor 'git push origin main; false' -l; git status --short",
  )
  passes(
    'git config --get core.hooksPath',
    'git config --global --get user.name',
    'git config --show-origin --get-all remote.origin.fetch',
    "git config --get-regexp '^alias'",
    'git config --get core.hooksPath hooks',
    'git config -l',
    'git config --list --show-origin',
    'git config core.hooksPath',
  )
})

describe('git symbolic-ref counts every word after -- as an argument', PARALLEL, () => {
  denied(
    'git symbolic-ref refs/heads/main -- -x',
    'git symbolic-ref -- refs/heads/main -x',
    'git symbolic-ref -q -- HEAD --short',
    'git symbolic-ref HEAD -- refs/heads/x',
  )
  passes(
    'git symbolic-ref HEAD',
    'git symbolic-ref -q --short HEAD',
    'git symbolic-ref -- HEAD',
    'git symbolic-ref --short -- HEAD',
  )
})

// --- When the guard does not understand --------------------------------------

describe('what git-guard cannot read, it denies', PARALLEL, () => {
  const broken = [
    ['input that is not JSON', 'not json'],
    ['empty input', ''],
    ['no command', { tool_name: 'Bash', tool_input: {} }],
    ['a command that is not text', { tool_name: 'Bash', tool_input: { command: 42 } }],
    ['an empty object', {}],
    ['null', 'null'],
    ['a list', []],
    ['no tool name', { tool_input: { command: 'ls' } }],
    ['a tool name that is not text', { tool_name: 42, tool_input: { command: 'ls' } }],
  ]
  for (const [name, event] of broken) it(name, async () => assertDenied(await hook(GIT_GUARD, event), name))
  denied('git log "x', 'echo $(git log', 'echo `git log', "cat <<'EOF'\ngit log")
  it('a folder that was deleted', async () => {
    const script = 'mkdir gone && cd gone && rmdir ../gone && exec "$0" "$1"'
    const event = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
    const result = await run('bash', ['-c', script, process.execPath, GIT_GUARD], event, { CLAUDE_PROJECT_DIR: '' })
    assertDenied(result, 'a deleted folder')
    assert.match(result.stderr, /current folder/)
  })
  it('more nested commands than it is willing to read', async () => {
    const many = Array.from({ length: 70 }, (_, i) => `echo $(echo ${i})`).join('; ')
    assertDenied(await shell(many), '70 nested commands')
  })
})

describe('the form of the answer', PARALLEL, () => {
  it('a denial explains itself on both channels', async () => {
    const result = await shell('git send-pack origin main')
    const output = decision(result)
    assert.equal(output.hookEventName, 'PreToolUse')
    assert.match(output.permissionDecisionReason, /allowlist/)
    assert.match(result.stderr, /allowlist/)
  })
  it('a question names the gate', async () => {
    assert.match(decision(await shell('git push origin main')).permissionDecisionReason, /Gate 2/)
  })
})

// Every harmless command, every separator, every gated command.
describe('chains never reach the question', PARALLEL, () => {
  for (const separator of ['&&', '||', ';', '|', '&', '\n']) {
    it(JSON.stringify(separator), async () => {
      const before = ['echo ok', 'true', 'cd src', 'npm test', 'git status']
      const gated = ['git commit -m x', 'git push origin main', 'git pull --ff-only', 'git merge main']
      const chains = before.flatMap((b) => gated.map((g) => `${b} ${separator} ${g}`))
      for (const chain of chains) assertDenied(await shell(chain), chain)
    })
  }
})

// --- file-guard --------------------------------------------------------------

describe('file-guard', PARALLEL, () => {
  const edit = (tool, input, env) => hook(FILE_GUARD, { tool_name: tool, tool_input: input }, env)
  const write = (path, env, cwd) => hook(FILE_GUARD, { tool_name: 'Write', tool_input: { file_path: path }, cwd }, env)
  let count = 0
  // A folder of its own, with the files that are given.
  const folder = (files = {}) => {
    const at = join(PROJECT, `g${count++}`); mkdirSync(at)
    for (const [name, content] of Object.entries(files)) { mkdirSync(dirname(join(at, name)), { recursive: true }); writeFileSync(join(at, name), content) }
    return at
  }

  for (const path of [
    '.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/any.mjs', '.claude/protected-paths.txt',
    '.githooks/pre-commit', '.husky/pre-push', '.git/config', '.git/hooks/pre-commit', '.GIT/config',
    '.claude/hooks/../settings.json', 'src/../.git/config', 'packages/a/.git/config',
    join(PROJECT, '.claude/settings.json'),
  ]) it(`${path.replace(PROJECT, '<project>')} is protected`, async () => assertDenied(await write(path), path))

  for (const path of ['README.md', 'src/index.ts', '.gitignore', '.github/workflows/test.yml', '.claude/skills/x/SKILL.md', '/tmp/x.md']) {
    it(`${path} passes`, async () => assertPasses(await write(path), path))
  }

  it('Edit, MultiEdit and NotebookEdit are covered', async () => {
    assertDenied(await edit('Edit', { file_path: '.git/config' }), 'Edit')
    assertDenied(await edit('MultiEdit', { edits: [{ file_path: 'README.md' }, { file_path: '.git/config' }] }), 'MultiEdit')
    assertDenied(await edit('NotebookEdit', { notebook_path: '.claude/hooks/x.ipynb' }), 'NotebookEdit')
  })
  it('another tool passes', async () => assertPasses(await edit('Bash', { command: 'ls' }), 'Bash'))
  it('input that is not JSON is denied', async () => assertDenied(await hook(FILE_GUARD, 'not json'), 'not json'))
  it('a call without a path is denied', async () => assertDenied(await edit('Write', {}), 'no path'))

  it('a symbolic link does not hide the target', async () => {
    mkdirSync(join(PROJECT, '.githooks'), { recursive: true })
    symlinkSync(join(PROJECT, '.githooks'), join(PROJECT, 'innocent'))
    assertDenied(await write('innocent/pre-commit'), 'link')
  })
  it('the real file behind a protected link is protected, and its neighbours are not', async () => {
    const home = folder({ 'dotfiles/settings.json': '{}', 'dotfiles/gitconfig': '', '.claude/x': '', 'shared/a.sh': '', 'p/.claude/x': '', 'plugin/x.mjs': '' })
    symlinkSync('../dotfiles/settings.json', join(home, '.claude/settings.json')); symlinkSync('dotfiles/gitconfig', join(home, '.gitconfig'))
    symlinkSync('../../shared', join(home, 'p/.claude/hooks')); symlinkSync('plugin', join(home, 'plugin-link'))
    const env = { HOME: home, CLAUDE_PROJECT_DIR: join(home, 'p'), CLAUDE_PLUGIN_ROOT: join(home, 'plugin-link') }
    for (const path of ['.claude/settings.json', 'dotfiles/settings.json', 'dotfiles/gitconfig', 'shared/a.sh', 'shared/new.sh', 'plugin/x.mjs']) assertDenied(await write(join(home, path), env), path)
    for (const path of ['dotfiles/vimrc', '.claude/notes.md', 'sharedx/a.sh', 'p/a']) assertPasses(await write(join(home, path), env), path)
  })
  it('a link to a protected file that does not exist yet', async () => {
    const at = folder({ '.claude/x': '', 'a/b/x': '' }), env = { CLAUDE_PROJECT_DIR: at }
    symlinkSync('.claude/settings.local.json', join(at, 'notes.json')); symlinkSync('notes.json', join(at, 'again.json'))
    symlinkSync('.claude/hooks', join(at, 'scripts')); symlinkSync('new.json', join(at, 'fine.json'))
    symlinkSync('a/b', join(at, 'deep')); symlinkSync('../../.claude/settings.json', join(at, 'a/b/up.json'))
    for (const path of ['notes.json', 'again.json', 'scripts/x.sh', 'deep/up.json']) assertDenied(await write(path, env), path)
    assertPasses(await write('fine.json', env), 'fine.json')
  })
  it('a link that turns in a circle is denied', async () => {
    const at = folder(); symlinkSync('b', join(at, 'a')); symlinkSync('a', join(at, 'b'))
    assert.equal((await write(join(at, 'a'))).status, 2)
  })
  it('a tilde is the home folder, and a relative path starts from the folder of the call', async () => {
    const home = folder({ '.claude/x': '' }), at = folder({ 'web/.git/x': '', 'web/src/x': '' }), env = { HOME: home, CLAUDE_PROJECT_DIR: at }
    assertDenied(await write('~/.claude/settings.json', env), 'tilde')
    assertPasses(await write('~/notes.md', env), 'tilde')
    assertDenied(await write('../../.claude/settings.json', env, join(at, 'web/src')), 'relative')
    assertDenied(await write('.claude/settings.json', env), 'relative, without a folder')
    assertPasses(await write('.claude/settings.json', env, join(at, 'web/src')), 'another project')
  })
  it('git hooks are protected also above the folder where Claude Code was started', async () => {
    const at = folder({ '.husky/pre-commit': '', '.githooks/pre-commit': '', 'packages/web/x': '' }), env = { CLAUDE_PROJECT_DIR: join(at, 'packages/web') }
    for (const path of ['.husky/pre-commit', '.githooks/pre-commit', 'packages/api/.husky/pre-push']) assertDenied(await write(join(at, path), env), path)
    assertPasses(await write(join(at, 'husky/pre-commit'), env), 'husky')
  })
  it('a git folder with another name, and not the work next to it or inside it', async () => {
    const at = folder(), git = (...args) => execFileSync('git', args, { cwd: at, stdio: 'ignore' })
    git('init', '-q', '--bare', '.bare'); writeFileSync(join(at, '.git'), 'gitdir: ./.bare\n')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.bare=false', '--work-tree=.', 'commit', '-q', '--allow-empty', '-m', '0')
    git('worktree', 'add', '-q', '-b', 'one', 'one'); git('worktree', 'add', '-q', '-b', 'two', '.bare/two')
    const env = { CLAUDE_PROJECT_DIR: join(at, 'one') }
    for (const path of ['.bare/config', '.bare/hooks/pre-commit', '.bare/worktrees/one/two-gates/diff.json']) assertDenied(await write(join(at, path), env), path)
    for (const path of ['one/src/x.ts', 'notes.md', '.bare/two/src/x.ts']) assertPasses(await write(join(at, path), env), path)
  })
  it('the git configuration of the user is protected, and not the rest of its folder', async () => {
    const home = folder(), env = { HOME: home, XDG_CONFIG_HOME: '' }
    for (const path of ['.gitconfig', '.config/git/config']) assertDenied(await write(join(home, path), env), path)
    assertDenied(await write(join(home, 'xdg/git/config'), { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') }), 'XDG_CONFIG_HOME')
    for (const path of ['.config/git/ignore', '.config/other/config', '.gitconfig.md']) assertPasses(await write(join(home, path), env), path)
  })
  it('the plugin and the user settings are protected', async () => {
    const plugin = join(PROJECT, 'plugin-copy'), config = join(PROJECT, 'user-config')
    assertDenied(await write(join(plugin, 'scripts/git-guard.mjs'), { CLAUDE_PLUGIN_ROOT: plugin }), 'plugin')
    assertDenied(await write(join(config, 'settings.json'), { CLAUDE_CONFIG_DIR: config }), 'user settings')
  })
  it('protected-paths.txt adds files and folders', async () => {
    const other = join(PROJECT, 'with-list')
    mkdirSync(join(other, '.claude'), { recursive: true })
    writeFileSync(join(other, '.claude/protected-paths.txt'), '# comment\nscripts/deploy.sh\ninfra/**\n')
    const env = { CLAUDE_PROJECT_DIR: other }
    assertDenied(await write('scripts/deploy.sh', env), 'listed file')
    assertDenied(await write('infra/a/b.tf', env), 'listed folder')
    assertPasses(await write('scripts/build.sh', env), 'not listed')
  })
  const listed = (...lines) => { const at = folder({ '.claude/protected-paths.txt': `${lines.join('\n')}\n`, 'app/[id]/page.tsx': '' }); return { at, env: { CLAUDE_PROJECT_DIR: at } } }
  for (const line of ['infra', 'infra/', 'infra/**', './infra/', 'infra\r', '<project>/infra', '  infra  ']) {
    it(`the line ${JSON.stringify(line)} protects the folder`, async () => {
      const { at, env } = listed(line)
      if (line.startsWith('<')) writeFileSync(join(at, '.claude/protected-paths.txt'), `${at}/infra\n`)
      for (const path of ['infra', 'infra/main.tf', 'infra/a/b.tf']) assertDenied(await write(path, env), path)
      for (const path of ['infrastructure/x', 'src/infra/x', 'x']) assertPasses(await write(path, env), path)
    })
  }
  for (const line of ['migrations/*', '*.pem', 'src/**/*.sql', '**/x', 'k?y', '[ab].pem', '!infra/x', '~/x', 'infra # the servers', 'a\\b']) {
    it(`the line ${line} is not understood: every edit is denied, and the message shows it`, async () => {
      const result = await write('README.md', listed('scripts/deploy.sh', line).env)
      assertDenied(result, line); assert.ok(result.stderr.includes(`\`${line}\``), result.stderr)
    })
  }
  it('the line ** protects the whole project', async () => {
    const { at, env } = listed('**')
    assertDenied(await write('src/x', env), 'inside'); assertPasses(await write(`${at}-other/x`, env), 'outside')
  })
  it('a line with brackets that is the name of a file protects it', async () => {
    const { env } = listed('app/[id]/page.tsx')
    assertDenied(await write('app/[id]/page.tsx', env), 'listed'); assertPasses(await write('app/i/page.tsx', env), 'not listed')
  })
})

// --- The rest of the plugin --------------------------------------------------

describe('sabotage.sh', () => {
  const script = join(PLUGIN, 'scripts/sabotage.sh')
  const sabotage = (...args) => run('bash', [script, ...args], '', { TMPDIR: PROJECT })
  // A file of its own for each test, with a folder of its own for the copies.
  let count = 0
  const setup = (text) => {
    const name = `s${count++}`, tmp = join(PROJECT, `${name}.tmp`), file = join(PROJECT, name), store = join(tmp, 'two-gates-sabotage')
    mkdirSync(tmp); writeFileSync(file, text)
    return {
      name, file, store,
      write: (now) => writeFileSync(file, now), read: () => readFileSync(file, 'utf8'),
      copies: () => readdirSync(store).map((copy) => readFileSync(join(store, copy), 'utf8')),
      run: (command, path = name, env) => run('bash', [script, command, path], '', { TMPDIR: tmp, ...env }),
    }
  }

  it('backs up and restores byte for byte', async () => {
    const file = join(PROJECT, 'target.txt')
    writeFileSync(file, 'original\n')
    assert.equal((await sabotage('backup', 'target.txt')).status, 0)
    writeFileSync(file, 'sabotaged\n')
    assert.equal((await sabotage('restore', 'target.txt')).status, 0)
    assert.equal(readFileSync(file, 'utf8'), 'original\n')
  })
  it('there is no compare', async () => {
    const s = setup('x\n'); await s.run('backup')
    const { status, stderr } = await s.run('compare')
    assert.equal(status, 64); assert.match(stderr, /unknown command: compare \(backup or restore\)/)
  })
  it('a restore keeps what it replaces, each time, and says where', async () => {
    const s = setup('good\n'), saved = []
    for (const work of ['a day of work\n', 'another day\n']) {
      await s.run('backup'); s.write(work); chmodSync(s.file, 0o600)
      const { status, stdout } = await s.run('restore')
      assert.equal(status, 0); assert.equal(s.read(), 'good\n')
      saved.push(stdout.match(/^restore: .* differed from the backup\. What it held is in (.*)$/m)?.[1])
    }
    assert.deepEqual(saved.map((file) => readFileSync(file, 'utf8')), ['a day of work\n', 'another day\n'])
    assert.equal((statSync(dirname(saved[0])).mode & 0o777).toString(8), '700')
  })
  it('a restore that cannot keep what it replaces does not replace it', async () => {
    const s = setup('good\n'); await s.run('backup'); s.write('a day of work\n')
    writeFileSync(`${s.store}-replaced`, 'in the way')
    assert.notEqual((await s.run('restore')).status, 0)
    assert.equal(s.read(), 'a day of work\n'); assert.deepEqual(s.copies(), ['good\n'])
  })
  it('a restore of a file that did not change, or that is gone, keeps nothing', async () => {
    const s = setup('good\n')
    for (const change of [() => {}, () => rmSync(s.file)]) {
      await s.run('backup'); change()
      const { status, stdout } = await s.run('restore')
      assert.deepEqual([status, stdout, s.read()], [0, `restore: ${s.name} is identical to the backup\n`, 'good\n'])
    }
  })
  it('after a restore the date is new, so that make builds again', async () => {
    const s = setup('good\n'); utimesSync(s.file, 1e9, 1e9); chmodSync(s.file, 0o750)
    const start = Math.floor(Date.now() / 1000) * 1000
    await s.run('backup'); s.write('broken\n'); await s.run('restore')
    assert.ok(statSync(s.file).mtimeMs >= start); assert.equal((statSync(s.file).mode & 0o777).toString(8), '750')
  })
  it('from a subfolder, without the variables of Claude Code, the files of the gate are refused', async () => {
    const at = join(PROJECT, 'mono'), copy = join(at, 'plugin/scripts')
    mkdirSync(join(at, 'packages/web/.claude'), { recursive: true }); mkdirSync(join(at, '.claude')); mkdirSync(copy, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: at })
    for (const name of ['sabotage.sh', 'file-guard.mjs']) copyFileSync(join(PLUGIN, 'scripts', name), join(copy, name))
    for (const path of ['.claude/settings.json', 'packages/web/.claude/settings.json', 'packages/web/x.js']) writeFileSync(join(at, path), '')
    const backup = (path) => run('bash', ['-c', 'cd "$1" && unset CLAUDE_PROJECT_DIR CLAUDE_PLUGIN_ROOT && bash "$2" backup "$3"', '-', join(at, 'packages/web'), join(copy, 'sabotage.sh'), path], '', { TMPDIR: at })
    for (const path of ['../../.claude/settings.json', join(at, '.claude/settings.json'), '.claude/settings.json', join(copy, 'file-guard.mjs')]) assert.equal((await backup(path)).status, 65, path)
    assert.equal((await backup('x.js')).status, 0)
  })
  it('a refusal gives the reason of the file guard', async () => {
    const at = join(PROJECT, 'bad-line'); mkdirSync(join(at, '.claude'), { recursive: true })
    writeFileSync(join(at, '.claude/protected-paths.txt'), '*.pem\n'); writeFileSync(join(at, 'x'), '')
    const { status, stderr } = await run('bash', [script, 'backup', 'x'], '', { TMPDIR: at, CLAUDE_PROJECT_DIR: at })
    assert.equal(status, 65); assert.match(stderr, /`\*\.pem`/)
  })
  it('a restore uses the copy up: a second one fails and leaves later work alone', async () => {
    const s = setup('first\n')
    await s.run('backup'); assert.equal((await s.run('restore')).status, 0)
    assert.deepEqual(s.copies(), [])
    s.write('later work\n')
    assert.equal((await s.run('restore')).status, 67)
    assert.equal(s.read(), 'later work\n')
  })
  it('a restore that did not work keeps the copy', async () => {
    const s = setup('good\n'), bin = join(PROJECT, 'bin')
    await s.run('backup'); s.write('broken\n')
    mkdirSync(bin); writeFileSync(join(bin, 'cp'), '#!/bin/sh\n'); chmodSync(join(bin, 'cp'), 0o755)
    const result = await s.run('restore', s.name, { PATH: `${bin}:${process.env.PATH}` })
    assert.equal(result.status, 1); assert.match(result.stderr, /DIFFERS/)
    assert.deepEqual(s.copies(), ['good\n'])
    assert.equal((await s.run('restore')).status, 0); assert.equal(s.read(), 'good\n')
  })
  it('a second backup is refused, and says where the first is and when it was made', async () => {
    const s = setup('good\n')
    utimesSync(s.file, 1e9, 1e9) // the date is that of the backup, not that of the file
    const start = Math.floor(Date.now() / 1000) * 1000
    await s.run('backup'); s.write('broken\n')
    const { status, stderr } = await s.run('backup')
    assert.equal(status, 73)
    assert.deepEqual(s.copies(), ['good\n'])
    const [, copy, date] = stderr.match(/not restored: (.*), made on (.*?)\. /) ?? []
    assert.equal(copy && readFileSync(copy, 'utf8'), 'good\n', stderr)
    assert.ok(Date.parse(date) >= start && Date.parse(date) <= Date.now(), stderr)
    await s.run('restore'); assert.equal(s.read(), 'good\n')
  })
  it('another way to write the same path finds the same copy', async () => {
    const s = setup('good\n'); symlinkSync(PROJECT, join(PROJECT, 'linked'))
    await s.run('backup'); s.write('broken\n')
    for (const path of [`./${s.name}`, `linked/${s.name}`, s.file]) assert.equal((await s.run('backup', path)).status, 73, path)
    assert.equal((await s.run('restore', `linked/${s.name}`)).status, 0)
    assert.equal(s.read(), 'good\n'); assert.deepEqual(s.copies(), [])
  })
  it('a copy cut short is not a backup', async () => {
    const s = setup('x'.repeat(100_000))
    const cut = await run('bash', ['-c', 'ulimit -f 8; bash "$@"', '-', script, 'backup', s.name], '', { TMPDIR: join(PROJECT, `${s.name}.tmp`) })
    assert.notEqual(cut.status, 0)
    assert.equal((await s.run('restore')).status, 67); assert.equal(s.read().length, 100_000)
    assert.equal((await s.run('backup')).status, 0)
  })
  it('only the user can read the folder of the copies, also when it was there before', async () => {
    const s = setup('x\n'), old = setup('x\n')
    mkdirSync(old.store); chmodSync(old.store, 0o755)
    for (const { run, store } of [s, old]) { await run('backup'); assert.equal((statSync(store).mode & 0o777).toString(8), '700') }
  })
  it('refuses the files of the gate', async () => {
    assert.equal((await sabotage('backup', '.claude/settings.json')).status, 65)
  })
  it('refuses to restore without a backup', async () => {
    copyFileSync(join(REPO, 'LICENSE'), join(PROJECT, 'other.txt'))
    const { status, stderr } = await sabotage('restore', 'other.txt')
    assert.equal(status, 67); assert.ok(stderr.includes(` in ${join(PROJECT, 'two-gates-sabotage')}: `) && stderr.includes('TMPDIR'), stderr)
  })
})

describe('sabotage.sh keeps its copies in the git folder', () => {
  const script = join(PLUGIN, 'scripts/sabotage.sh')
  const git = (at, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: at, encoding: 'utf8' })
  const names = (folder) => (existsSync(folder) ? readdirSync(folder) : [])
  // A repository with `src/x.js` in a commit, and a temporary folder of its own.
  const setup = (name) => {
    const at = join(realpathSync(PROJECT), name), tmp = `${at}.tmp`, file = join(at, 'src/x.js')
    mkdirSync(join(at, 'src'), { recursive: true }); mkdirSync(tmp); writeFileSync(file, 'good\n')
    git(at, 'init', '-q'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'x')
    return {
      at, tmp, file, store: join(at, '.git/two-gates/sabotage'),
      write: (now) => writeFileSync(file, now), read: () => readFileSync(file, 'utf8'),
      run: (command, path = 'src/x.js', env) => run('bash', [script, command, path], '', { TMPDIR: tmp, CLAUDE_PROJECT_DIR: at, ...env }),
    }
  }

  it('a temporary folder emptied between backup and restore loses nothing', async () => {
    const s = setup('emptied')
    assert.equal((await s.run('backup')).status, 0)
    s.write('broken\n'); rmSync(s.tmp, { recursive: true }); mkdirSync(s.tmp)
    const { status, stdout, stderr } = await s.run('restore')
    assert.equal(status, 0, stderr); assert.equal(s.read(), 'good\n')
    const [replaced] = names(`${s.store}-replaced`)
    assert.ok(stdout.includes(`What it held is in ${join(`${s.store}-replaced`, replaced)}\n`), stdout)
    assert.equal(readFileSync(join(`${s.store}-replaced`, replaced), 'utf8'), 'broken\n')
    assert.deepEqual(names(s.tmp), [])
  })
  it('git status does not show the copies, and only the user can read them', async () => {
    const s = setup('status')
    await s.run('backup'); s.write('broken\n'); await s.run('restore'); await s.run('backup')
    assert.equal((await s.run('backup')).status, 73)
    for (const folder of [s.store, `${s.store}-replaced`]) {
      assert.equal(names(folder).length, 1, folder); assert.equal((statSync(folder).mode & 0o777).toString(8), '700')
    }
    assert.equal(git(s.at, 'status', '--porcelain', '--untracked-files=all', '--ignored'), '')
  })
  it('a worktree has its own copies', async () => {
    const s = setup('main-tree'), tree = join(s.at, '../side-tree'), file = join(tree, 'src/x.js')
    git(s.at, 'worktree', 'add', '-q', '-b', 'side', tree)
    const inTree = (command) => s.run(command, 'src/x.js', { CLAUDE_PROJECT_DIR: tree })
    assert.equal((await inTree('backup')).status, 0)
    assert.equal(names(join(s.at, '.git/worktrees/side-tree/two-gates/sabotage')).length, 1); assert.deepEqual(names(s.store), [])
    assert.equal(git(tree, 'status', '--porcelain', '--ignored'), '')
    writeFileSync(file, 'broken\n'); s.write('work in the main tree\n')
    assert.equal((await s.run('restore')).status, 67); assert.equal(s.read(), 'work in the main tree\n')
    assert.equal((await inTree('restore')).status, 0); assert.equal(readFileSync(file, 'utf8'), 'good\n')
  })
  it('the place depends on the file, not on the project or on GIT_DIR', async () => {
    const s = setup('project'), other = setup('other-project')
    await s.run('backup', other.file, { GIT_DIR: join(s.at, '.git') })
    assert.deepEqual([names(s.store).length, names(other.store).length], [0, 1])
    other.write('broken\n'); assert.equal((await s.run('restore', other.file)).status, 0); assert.equal(other.read(), 'good\n')
  })
  it('for a file in no repository the copies are in the temporary folder', async () => {
    const s = setup('with-loose-file'), loose = join(s.at, '../loose.txt'), store = join(s.tmp, 'two-gates-sabotage')
    writeFileSync(loose, 'good\n')
    assert.equal((await s.run('backup', loose)).status, 0)
    assert.deepEqual([names(store).length, names(s.store).length], [1, 0])
    writeFileSync(loose, 'broken\n'); assert.equal((await s.run('restore', loose)).status, 0)
    assert.equal(readFileSync(loose, 'utf8'), 'good\n'); assert.equal(names(`${store}-replaced`).length, 1)
  })
  it('"no backup" gives the whole path that it looked for, and the folder of the copies', async () => {
    const s = setup('subfolder'); await s.run('backup'); s.write('broken\n')
    const { status, stderr } = await run('bash', ['-c', 'cd "$1" && unset CLAUDE_PROJECT_DIR && bash "$2" restore src/x.js', '-', join(s.at, 'src'), script], '', { TMPDIR: s.tmp })
    assert.equal(status, 67); assert.ok(stderr.startsWith(`restore: no backup of ${join(s.at, 'src/src/x.js')} in ${s.store}: `), stderr)
    assert.equal(s.read(), 'broken\n'); assert.equal((await s.run('restore')).status, 0)
  })
  it('if the folder of the file is gone, the copy is found and kept', async () => {
    const s = setup('folder-gone'); await s.run('backup'); rmSync(join(s.at, 'src'), { recursive: true })
    const { status, stderr } = await s.run('restore')
    assert.notEqual(status, 0); assert.doesNotMatch(stderr, /no backup/); assert.equal(names(s.store).length, 1)
    mkdirSync(join(s.at, 'src')); assert.equal((await s.run('restore')).status, 0); assert.equal(s.read(), 'good\n')
  })
})

describe('the plugin is wired as the README says', () => {
  const { hooks } = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8'))
  it('both hooks block when they fail, and use no absolute path', () => {
    const all = hooks.PreToolUse.flatMap((entry) => entry.hooks)
    assert.equal(all.length, 2)
    for (const h of all) {
      assert.equal(h.onFailure, 'block')
      assert.ok(h.args[0].startsWith('${CLAUDE_PLUGIN_ROOT}/'))
      readFileSync(h.args[0].replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN))
    }
  })
  it('the git commands that the skills tell Claude to run pass the guard', async () => {
    const commands = ['premise-check', 'gate-diff'].flatMap((skill) => {
      const text = readFileSync(join(PLUGIN, 'skills', skill, 'SKILL.md'), 'utf8')
      return [...text.matchAll(/^ *```bash\n([\s\S]*?)^ *```/gm)].flatMap((m) => m[1].split('\n').map((l) => l.trim()).filter(Boolean))
    })
    assert.ok(commands.length >= 4, `only ${commands.length} commands found`)
    for (const command of commands) assertPasses(await shell(command.replaceAll('$out', 'x.diff')), command)
  })
  // The reviewer can be another Claude, not the person who says yes.
  it('no text takes for granted that the person has read the diff', () => {
    const files = ['.claude-plugin', 'agents', 'examples', 'hooks', 'scripts', 'skills'].flatMap((folder) =>
      readdirSync(join(PLUGIN, folder), { recursive: true }).map((name) => join(folder, name)).filter((name) => statSync(join(PLUGIN, name)).isFile()))
    for (const name of ['README.md', ...files]) {
      // A sentence can go on in the next string of a list, or on the next line.
      const text = readFileSync(join(PLUGIN, name), 'utf8').replace(/[\s'"`,*_/#]+/g, ' ')
      assert.doesNotMatch(text, /\byou read\b|\bhave read the diff\b/i, name)
    }
  })
})
