// Tests for the link between the diff that was given and the commit. Run with: node --test
//
// They run the three programs as Claude Code does, in throwaway repositories:
// `gate-diff` writes the diff, `git-guard` answers before the commit, and
// `after-commit` looks at it afterwards. The commits here are real, so the guard
// can be compared with what git really did. That list is built by this file, not
// by the code under test.
//
// To test a modified copy of the scripts (for a sabotage), point SCRIPTS at it.

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPTS = process.env.SCRIPTS || fileURLToPath(new URL('../scripts/', import.meta.url))
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'two-gates-changes-')))
after(() => rmSync(ROOT, { recursive: true, force: true }))
const PARALLEL = { concurrency: 6 }
const ENV = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_EDITOR: 'true', GIT_ALLOW_PROTOCOL: 'file',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
}

// --- A throwaway repository --------------------------------------------------

let count = 0
class Repo {
  constructor({ empty = false, init = [] } = {}, folder = join(ROOT, `r${count++}`)) {
    this.dir = folder
    this.out = `${folder}.diff`
    mkdirSync(folder, { recursive: true })
    this.git('init', '-q', '-b', 'main', ...init)
    if (empty) return
    for (const name of ['a', 'b', 'c', 'old', 'gone', 'run.sh']) this.write(name, `${name}\n1\n2\n3\n4\n`)
    this.write('.gitignore', '.env\n*.diff\n')
    this.write('sub/x', 'x\n')
    this.save('0')
  }
  git(...args) { return execFileSync('git', args, { cwd: this.dir, env: ENV, stdio: 'pipe' }).toString() }
  // Without the lock, `git status` does not rewrite the index that a test is watching.
  status() { return this.git('--no-optional-locks', 'status', '--porcelain=v2') }
  path(name) { return join(this.dir, name) }
  write(name, text) { mkdirSync(dirname(this.path(name)), { recursive: true }); writeFileSync(this.path(name), text) }
  script(name, text) { this.write(name, `#!/bin/sh\n${text}\n`); chmodSync(this.path(name), 0o755) }
  stage(...names) { this.git('add', ...(names.length ? names : ['-A'])) }
  save(message, ...paths) { if (!paths.length) this.stage(); this.git('commit', '-q', '-m', message, ...paths) }
  asked() { return JSON.parse(readFileSync(this.path('.git/two-gates/asked.json'), 'utf8')) }
  code() { return readFileSync(this.out, 'utf8').match(/^Two Gates diff ([0-9a-f]{6}), /)?.[1] }
}

const node = (script, args, input, cwd, env = {}) => new Promise((done) => {
  const child = execFile(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env: { ...ENV, ...env } }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }))
  child.stdin.on('error', () => {})
  child.stdin.end(input)
})
async function give(repo, out = repo.out, env) {
  const result = await node('gate-diff.mjs', [out], '', repo.dir, env)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const diffOf = (repo) => readFileSync(repo.out, 'utf8')
const event = (command, cwd, more) => JSON.stringify({ tool_name: 'Bash', tool_use_id: 'call-1', cwd, tool_input: { command, ...more } })
// What the person sees in the prompt, as lines.
async function ask(repo, command = 'git commit -m x', { cwd = repo.dir, more, env } = {}) {
  const result = await node('git-guard.mjs', [], event(command, cwd, more), cwd, env)
  assert.equal(result.status, 0, result.stderr)
  const { permissionDecision, permissionDecisionReason: reason, updatedInput } = JSON.parse(result.stdout).hookSpecificOutput
  assert.equal(permissionDecision, 'ask')
  const lines = (updatedInput?.description ?? '').split('\n')
  assert.ok(reason.startsWith(lines[0]) && lines[0] !== '', `the reason does not start with the verdict: ${reason}`)
  for (const line of lines) assert.ok(line.length <= 40, `too long for a phone: ${line}`)
  return { lines, first: lines[0], text: lines.join('\n'), updatedInput }
}
// What the person sees after the commit. Empty when there is nothing to say.
async function afterwards(repo, command = 'git commit -m x', hook_event_name = 'PostToolUse') {
  const result = await node('after-commit.mjs', [], JSON.stringify({ ...JSON.parse(event(command, repo.dir)), hook_event_name }), repo.dir)
  assert.equal(result.status, 0, result.stderr)
  const text = result.stdout ? JSON.parse(result.stdout).systemMessage : ''
  for (const line of text.split('\n')) assert.ok(line.length <= 40, `too long for a phone: ${line}`)
  return text
}
const edit = (repo) => { repo.write('a', 'new a\n'); repo.write('b', 'new b\n') }
const same = (repo) => new RegExp(`^Gate 2: SAME as diff ${repo.code()}\\.\\n`)

// --- Before the yes ----------------------------------------------------------

describe('what the person sees before the yes', PARALLEL, () => {
  it('the same diff', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.stage()
    assert.deepEqual((await ask(repo)).lines, [`Gate 2: SAME as diff ${repo.code()}.`, '2 files, recorded just now.', `Is ${repo.code()} the diff that was reviewed?`])
  })
  it('a different diff, with the names', async () => {
    const repo = new Repo(); edit(repo); repo.write('c', 'new c\n')
    await give(repo); repo.write('a', 'other\n'); repo.write('z', 'z\n'); repo.stage('a', 'b', 'z')
    assert.deepEqual((await ask(repo)).lines, [
      `Gate 2: DIFFERENT from diff ${repo.code()}.`, 'Recorded just now.', 'Not as in it (1):', '  a', 'Never in it (1):', '  z', 'Left out (1):', '  c',
    ])
  })
  it('a part of the diff', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.stage('a')
    assert.deepEqual((await ask(repo)).lines, [`Gate 2: PART of diff ${repo.code()}.`, '1 of 2 files, recorded just now.', 'Left out (1):', '  b', `Is ${repo.code()} the diff that was reviewed?`])
  })
  it('no diff recorded, and at most three names', async () => {
    const repo = new Repo()
    for (const n of [1, 2, 3, 4, 5]) repo.write(`n${n}`, 'n')
    repo.stage()
    assert.deepEqual((await ask(repo)).lines, ['Gate 2: NO DIFF RECORDED.', 'Nothing was compared.', 'This commit changes 5 files:', '  n1', '  n2', '  n3', '  and 2 more'])
  })
  it('no file changes, and an amend says what it does', async () => {
    const repo = new Repo()
    assert.deepEqual((await ask(repo, 'git commit --amend -m y')).lines, ['Gate 2: NO FILE CHANGES.', 'It replaces the last commit.'])
  })
  it('the age of the diff', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.stage()
    const file = repo.path('.git/two-gates/diff.json'), record = JSON.parse(readFileSync(file, 'utf8'))
    for (const [minutes, text] of [[4, '4 min ago'], [60 * 5, '5 h ago'], [60 * 24 * 3, '3 days ago']]) {
      writeFileSync(file, JSON.stringify({ ...record, at: Date.now() - minutes * 60_000 }))
      assert.match((await ask(repo)).text, new RegExp(`2 files, recorded ${text}\\.`))
    }
  })
  it('every field of the call is kept, and only the description changes', async () => {
    const repo = new Repo()
    const more = { description: 'Create the commit', timeout: 300000, run_in_background: true, a_future_field: { x: [1] } }
    const { updatedInput, text } = await ask(repo, 'git commit -m x', { more })
    assert.deepEqual(updatedInput, { command: 'git commit -m x', ...more, description: text })
  })
})

// --- The four forms, against the real commit ---------------------------------

const everyKind = (repo) => {
  repo.write('new', 'n'); unlinkSync(repo.path('gone')); renameSync(repo.path('old'), repo.path('moved'))
  repo.write('pic', Buffer.from([0, 255, 1, 0])); chmodSync(repo.path('run.sh'), 0o755); symlinkSync('a', repo.path('link')); repo.write('a', 'new\n')
}
const moveSubmodule = (repo) => {
  repo.git('submodule', 'add', '-q', new Repo().dir, 'mod'); repo.save('s')
  const inside = new Repo({ empty: true }, repo.path('mod')); inside.write('a', 'zz'); inside.save('z')
}
// [what, how the work looks, options of the repository]
const WORK = [
  ['new, deleted, renamed, binary, mode and link', everyKind],
  ['strange names', (r) => { r.write('è spazio', '1'); r.write('two\nlines', '2'); r.write('tab\there', '3'); r.write('-m', '4'); r.write('a', '5') }],
  ['the first commit', (r) => { r.write('a', '1'); r.write('b', '2') }, { empty: true }],
  ['a SHA-256 repository', (r) => { r.write('a', '1') }, { empty: true, init: ['--object-format=sha256'] }],
  ['a file marked with `git add -N`', (r) => { edit(r); r.write('new', 'n'); r.git('add', '-N', 'new') }],
  ['a clean filter', (r) => { r.git('config', 'filter.up.clean', 'tr a-z A-Z'); r.write('.gitattributes', '*.big filter=up\n'); r.save('f'); r.write('x.big', 'abc\n'); r.write('a', 'z') }],
  ['line endings converted', (r) => { r.git('config', 'core.autocrlf', 'true'); r.write('a', 'q\r\nw\r\n') }],
  ['a split index', (r) => { r.git('update-index', '--split-index'); edit(r) }],
  ['a sparse checkout', (r) => { r.write('s1/f', '1'); r.write('s2/f', '2'); r.save('s'); r.git('sparse-checkout', 'set', '--cone', 's1'); r.write('s1/f', 'z') }],
  ['a merge in progress', (r) => { r.git('checkout', '-qb', 'o'); r.write('b', 'o\n'); r.save('o'); r.git('checkout', '-q', 'main'); r.write('c', 'm\n'); r.save('m'); r.git('merge', '--no-commit', '--no-ff', '-q', 'o') }],
  ['a submodule that moved, hidden in the configuration', (r) => { moveSubmodule(r); r.git('config', 'submodule.mod.ignore', 'all') }],
  ['untracked files hidden in the configuration', (r) => { r.git('config', 'status.showUntrackedFiles', 'no'); r.write('new', 'n'); r.write('a', 'z') }],
]
const FORMS = [
  ['git commit -m x', ['-m', 'x'], true],
  ['git commit -a -m x', ['-a', '-m', 'x'], false],
  ['git commit -am x', ['-am', 'x'], false],
  ['git commit --amend --no-edit', ['--amend', '--no-edit'], true],
]
const listOf = (repo, from) => {
  const parts = execFileSync('git', ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', from, 'HEAD'], { cwd: repo.dir, env: ENV }).toString('latin1').split('\0')
  return parts.flatMap((part, i) => (i % 2 ? [`${parts[i - 1]}\t${part}`] : [])).sort()
}
const CLOSES_MERGE = ['Gate 2: NOT COMPARED.', 'This closes a merge. What it drops from', 'the other branch is in no diff.']
// The guard answers, the real commit runs, and the two lists must be equal.
async function check(repo, [command, args, stage], cwd = repo.dir) {
  let head
  try { head = repo.git('rev-parse', '-q', '--verify', 'HEAD').trim() } catch { head = repo.git('hash-object', '-t', 'tree', '/dev/null').trim() }
  await give(repo)
  if (stage) repo.stage()
  const seen = await ask(repo, command, { cwd })
  execFileSync('git', ['commit', '-q', ...args], { cwd, env: ENV, stdio: 'pipe' })
  const real = listOf(repo, head)
  assert.ok(real.length > 0)
  assert.deepEqual(repo.asked().list.sort(), real)
  assert.equal(await afterwards(repo, command), '')
  return seen
}
describe('the guard knows what the real commit will contain', PARALLEL, () => {
  for (const [what, work, options] of WORK) {
    for (const form of FORMS) {
      if (options?.empty && form[0] !== 'git commit -m x') continue // nothing to amend, nothing tracked
      if (what === 'a merge in progress' && form[0].includes('--amend')) continue // git refuses it
      it(`${form[0]}: ${what}`, async () => {
        const repo = new Repo(options); work(repo)
        const seen = await check(repo, form)
        if (what === 'a merge in progress') assert.deepEqual(seen.lines, CLOSES_MERGE)
        else if (form[2]) assert.match(seen.text, same(repo)); else assert.match(seen.first, /SAME|PART/)
      })
    }
  }
  it('from a subfolder', async () => {
    const repo = new Repo(); edit(repo)
    assert.match((await check(repo, FORMS[2], repo.path('sub'))).text, same(repo))
  })
  it('a file still marked with `git add -N` does not enter', async () => {
    const repo = new Repo(); edit(repo); repo.write('new', 'n'); repo.git('add', '-N', 'new'); repo.stage('a', 'b')
    assert.match((await check(repo, ['git commit -m x', ['-m', 'x'], false])).text, /PART[^]*Left out \(1\):\n {2}new/)
  })
  it('in a linked worktree, with a record of its own', async () => {
    const main = new Repo()
    main.git('worktree', 'add', '-q', '-b', 'side', `${main.dir}-wt`)
    const repo = Object.create(main, { dir: { value: `${main.dir}-wt` }, out: { value: `${main.dir}-wt.diff` } })
    writeFileSync(join(repo.dir, 'a'), 'wt\n')
    await give(repo); repo.stage()
    assert.match((await ask(repo)).text, same(repo))
    assert.match((await ask(main)).first, /NO FILE CHANGES/)
    assert.ok(!existsSync(main.path('.git/two-gates/diff.json')))
  })
  for (const redirection of ['2>&1', '1>&2', '> /dev/null', '>/dev/null 2>&1', '2>> /dev/null', '< a', '3>&-']) {
    it(`a redirection that writes no file: ${redirection}`, async () => {
      const repo = new Repo(); edit(repo); await give(repo)
      assert.match((await ask(repo, `git commit -am x ${redirection}`)).text, same(repo))
    })
  }
  for (const command of ["git commit -F msg.diff", "git commit -m 'a title' -m 'a body'", 'git commit --message=x --signoff', 'git commit -q -s -mnote', 'git commit --all --file=msg.diff', 'git commit --allow-empty -m x',
    'git commit -sm x', 'git commit -qm x', 'git commit -sam x', 'git commit -vasqm x', 'git commit -as -m x', 'git commit -v -m x', 'git commit --verbose -m x', 'git commit -S -m x', 'git commit -Skey -m x',
    'git commit --gpg-sign -m x', 'git commit --gpg-sign=key -m x', 'git commit --no-gpg-sign -m x', "git commit -m x --trailer 'A: b'", "git commit -m x --trailer='A: b'", 'git commit -m --amend']) {
    it(`options that only touch the message: ${command}`, async () => {
      const repo = new Repo(); edit(repo)
      await give(repo); repo.stage()
      assert.match((await ask(repo, command)).text, same(repo))
    })
  }
})

// --- Differences that must be seen -------------------------------------------

describe('a difference is seen', PARALLEL, () => {
  const differs = (name, change, expected, work = edit, command) => it(name, async () => {
    const repo = new Repo(); work(repo)
    await give(repo); change(repo)
    const { text } = await ask(repo, command)
    assert.match(text, /^Gate 2: DIFFERENT from diff /)
    assert.ok(text.includes(expected), text)
  })
  const later = (change) => (repo) => { change(repo); repo.stage() }
  differs('a file changed after the diff', later((r) => r.write('a', 'other\n')), 'Not as in it (1):\n  a')
  differs('the same with -am', (r) => r.write('a', 'other\n'), 'Not as in it (1):\n  a', edit, 'git commit -am x')
  differs('a file added after the diff', later((r) => r.write('z', 'z')), 'Never in it (1):\n  z')
  differs('an ignored file forced in', later((r) => r.git('add', '-f', '.env')), 'Never in it (1):\n  .env', (r) => { edit(r); r.write('.env', 'K=1\n') })
  differs('only the mode', later((r) => chmodSync(r.path('a'), 0o755)), 'Not as in it (1):\n  a')
  differs('one byte of a binary', later((r) => r.write('pic', Buffer.from([0, 255, 2]))), 'Not as in it (1):\n  pic', (r) => r.write('pic', Buffer.from([0, 255, 1])))
  differs('another version was staged, and the file put back', (r) => { r.write('a', 'evil\n'); r.stage(); r.write('a', 'new a\n') }, 'Not as in it (1):\n  a')
  differs('HEAD moved on the same file, so the commit would undo it', (r) => { r.write('a', 'theirs\n'); r.save('k', 'a'); r.write('a', 'new a\n'); r.stage() }, 'Not as in it (1):\n  a')
  it('HEAD moved on another file: still the same', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.write('c', 'theirs\n'); repo.save('k', 'c'); repo.stage()
    assert.match((await ask(repo)).text, same(repo))
  })
  it('one piece of work in two commits: each is a part', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.stage('a')
    assert.match((await ask(repo)).text, /PART[^]*Left out \(1\):\n {2}b/)
    repo.save('1', 'a'); repo.stage()
    assert.deepEqual((await ask(repo)).lines, [`Gate 2: PART of diff ${repo.code()}.`, '1 of 2 files, recorded just now.', 'Already committed (1):', '  a', `Is ${repo.code()} the diff that was reviewed?`])
  })
  it('committed, and then changed again: the recorded version is left out', async () => {
    const repo = new Repo(); edit(repo)
    await give(repo); repo.save('1', 'a'); repo.write('a', 'newer\n'); repo.save('2', 'a'); repo.stage()
    assert.match((await ask(repo)).text, /PART[^]*Left out \(1\):\n {2}a/)
  })
  it('a file staged in part is not as in the diff, and nobody changed it later', async () => {
    const repo = new Repo(); repo.write('a', 'half\n'); repo.stage(); repo.write('a', 'whole\n')
    await give(repo)
    assert.deepEqual((await ask(repo)).lines, [`Gate 2: DIFFERENT from diff ${repo.code()}.`, 'Recorded just now.', 'Not as in it (1):', '  a'])
  })
  it('a record of an earlier version, without the commit it started from', async () => {
    const repo = new Repo(); edit(repo); await give(repo); repo.stage('a')
    const file = repo.path('.git/two-gates/diff.json'), { head, ...record } = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify(record))
    assert.match((await ask(repo)).text, /PART[^]*Left out \(1\):\n {2}b/)
  })
  it('an edit in the same instant as `git add`', async () => {
    const repo = new Repo(); repo.git('config', 'core.trustctime', 'false')
    const then = Math.floor(Date.now() / 1000) - 100
    const put = (text) => { repo.write('a', text); utimesSync(repo.path('a'), then, then) }
    put('AAAA'); repo.stage('a'); await give(repo)
    utimesSync(repo.path('.git/index'), then, then); put('BBBB')
    assert.match((await ask(repo, 'git commit -am x')).text, /DIFFERENT[^]*Not as in it \(1\):\n {2}a/)
  })
})

// --- A commit that closes a merge ---------------------------------------------

describe('a commit that closes a merge', PARALLEL, () => {
  // The other branch changes `b`, and the conflict is solved with our side.
  const dropped = () => {
    const repo = new Repo()
    repo.git('checkout', '-qb', 'o'); repo.write('b', 'their fix\n'); repo.save('o'); repo.git('checkout', '-q', 'main'); repo.write('b', 'ours\n'); repo.save('m')
    spawnSync('git', ['merge', '-q', 'o'], { cwd: repo.dir, env: ENV })
    repo.git('checkout', '--ours', 'b'); repo.stage()
    return repo
  }
  const closed = (repo) => assert.equal(repo.git('log', '-1', '--format=%p').trim().split(' ').length, 2)
  it('it drops the other branch, and no file changes', async () => {
    const repo = dropped()
    assert.match(await give(repo), /This closes a merge\. What it drops from the other branch is in no diff\.\n$/)
    assert.deepEqual((await ask(repo)).lines, CLOSES_MERGE)
    repo.git('commit', '-q', '-m', 'x'); closed(repo)
    assert.equal(await afterwards(repo), '')
  })
  it('it drops the other branch, next to a recorded change', async () => {
    const repo = dropped(); repo.write('a', 'new a\n')
    await give(repo); repo.stage()
    assert.deepEqual((await ask(repo)).lines, CLOSES_MERGE)
  })
  it('it is still checked after the commit', async () => {
    const repo = dropped(); await ask(repo)
    repo.write('late', '1'); repo.stage(); repo.git('commit', '-q', '-m', 'x'); closed(repo)
    assert.equal(await afterwards(repo), 'Committed: NOT what you approved.\nChanged after your yes (1):\n  late')
  })
  it('in a form that is not compared before the yes', async () => {
    const repo = dropped(), command = 'git commit -C HEAD'; await give(repo)
    const { lines } = await ask(repo, command)
    assert.deepEqual([lines[0], ...lines.slice(-2)], CLOSES_MERGE)
    repo.git('commit', '-q', '-C', 'HEAD'); closed(repo)
    assert.equal(await afterwards(repo, command), ['Committed: NOT COMPARED.', ...CLOSES_MERGE.slice(1)].join('\n'))
  })
  it('in a linked worktree, and not in the main one', async () => {
    const main = dropped(); main.save('done')
    main.git('worktree', 'add', '-q', '-b', 'side', `${main.dir}-wt`, 'HEAD~1')
    const repo = Object.create(main, { dir: { value: `${main.dir}-wt` } })
    repo.git('merge', '-q', '--no-commit', '--no-ff', 'o', '-X', 'ours')
    assert.deepEqual((await ask(repo)).lines, CLOSES_MERGE)
    edit(main); assert.doesNotMatch(await give(main), /merge/); main.stage()
    assert.match((await ask(main)).text, same(main))
  })
  it('a merge commit that is amended closes nothing', async () => {
    const repo = dropped(); repo.save('m2'); edit(repo); await give(repo); repo.stage()
    assert.match((await ask(repo, 'git commit --amend --no-edit')).text, same(repo))
    repo.git('commit', '-q', '--amend', '--no-edit')
    assert.equal(await afterwards(repo, 'git commit --amend --no-edit'), '')
  })
})

// --- When it cannot tell -----------------------------------------------------

describe('when it cannot tell, it says NOT COMPARED', PARALLEL, () => {
  const ready = async () => { const repo = new Repo(); edit(repo); await give(repo); repo.stage(); return repo }
  const unsure = ({ lines, text }, reason = lines[1]) => { assert.deepEqual(lines.slice(0, 2), ['Gate 2: NOT COMPARED.', reason]); assert.doesNotMatch(text, /SAME|PART/) }
  for (const command of [
    'git commit -m x a', 'git commit -m x -- a b', 'git commit -i -m x a', 'git commit --only -m x a', 'git commit -p -m x', 'git commit --interactive -m x',
    'git commit --pathspec-from-file=list -m x', 'git commit --fixup HEAD', 'git commit -C HEAD', 'git commit --dry-run', 'git commit --al -m x', 'git commit --a-new-option',
    'git commit -Sm x', 'git commit -im x', 'git commit -som x', 'git commit -pm x', 'git commit -sma x', 'git commit -sm x a', 'git commit --trailer A=b a', 'git commit -', 'git commit --author=x -m x', 'git commit --reset-author --amend -m x',
  ]) it(command, async () => unsure(await ask(await ready(), command)))
  // The shell opens the file before git starts: with `>` a tracked file is
  // emptied, and `-a` commits it. So these are not asked at all.
  for (const redirection of ['> log', '>log', '>> log', '2> log', '2>>log', '>& log', '<> log', '> "$FILE"', '> /dev/null 2> log', '2>&1 > log']) {
    it(`denied: git commit -am x ${redirection}`, async () => {
      const repo = await ready(), command = `git commit -am x ${redirection}`
      const result = await node('git-guard.mjs', [], event(command, repo.dir), repo.dir)
      assert.equal(result.status, 2)
      assert.match(result.stderr, /Remove the redirection/)
      assert.ok(!existsSync(repo.path('.git/two-gates/asked.json')))
    })
  }
  it('a conflict', async () => {
    const repo = new Repo()
    repo.git('checkout', '-qb', 'o'); repo.write('b', 'o\n'); repo.save('o'); repo.git('checkout', '-q', 'main'); repo.write('b', 'm\n'); repo.save('m')
    spawnSync('git', ['merge', '-q', 'o'], { cwd: repo.dir, env: ENV })
    unsure(await ask(repo), 'There are unresolved conflicts.')
  })
  for (const [what, text] of [['broken', '{'], ['empty', '{}'], ['with another code', '{"code":"000000","at":1,"list":[]}']]) {
    it(`a record that is ${what}`, async () => { const repo = await ready(); writeFileSync(repo.path('.git/two-gates/diff.json'), text); unsure(await ask(repo), 'The record of the diff is damaged.') })
  }
  it('-a with a submodule that git may leave out', async () => {
    const repo = new Repo(); moveSubmodule(repo); repo.git('config', 'diff.ignoreSubmodules', 'all'); edit(repo); await give(repo)
    unsure(await ask(repo, 'git commit -am x'), 'A submodule may be left out.')
  })
  it('not a repository', async () => { const dir = join(ROOT, 'plain'); mkdirSync(dir); unsure(await ask({ dir })) })
  for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) {
    it(`${name} in the environment`, async () => { const repo = await ready(); unsure(await ask(repo, undefined, { env: { [name]: repo.path(name === 'GIT_DIR' ? '.git' : 'x') } }), 'A GIT_ variable names a repository.') })
  }
  it('no time left', async () => {
    const repo = await ready()
    repo.git('config', 'filter.slow.clean', 'sleep 20; cat'); repo.write('.gitattributes', 'a filter=slow\n'); repo.write('a', 'again\n')
    const start = Date.now(), seen = await ask(repo, 'git commit -am x')
    unsure(seen, 'Git took more than 5 seconds.')
    assert.ok(Date.now() - start < 8000, 'the hook has 10 seconds')
  })
})

// --- What it must not do -----------------------------------------------------

describe('the comparison leaves the repository alone', PARALLEL, () => {
  it('index, objects, files and staging area do not change', async () => {
    const repo = new Repo(); everyKind(repo); repo.stage('a')
    const state = () => [
      readFileSync(repo.path('.git/index')).toString('hex'), statSync(repo.path('.git/index')).mtimeMs, readdirSync(repo.path('.git/objects'), { recursive: true }).sort(),
      repo.status(), readdirSync(repo.dir).sort(), readdirSync(repo.path('.git')).filter((name) => name !== 'two-gates').sort(),
    ]
    const before = state()
    await give(repo); await ask(repo); await ask(repo, 'git commit -am x')
    assert.deepEqual(state(), before)
  })
  it('a split index that expires stays as it is', async () => {
    const repo = new Repo(); repo.git('config', 'core.splitIndex', 'true'); repo.git('config', 'splitIndex.sharedIndexExpire', 'now')
    repo.write('a', 'staged\n'); repo.stage('a')
    const shared = () => readdirSync(repo.path('.git')).filter((name) => name.startsWith('sharedindex.')), [name, ...others] = shared()
    assert.ok(name && !others.length, 'the index is not split: this test proves nothing')
    utimesSync(repo.path(`.git/${name}`), 1e9, 1e9)
    for (const n of [1, 2, 3, 4, 5, 6]) repo.write(`n${n}`, 'n') // enough of them for a new shared index
    await give(repo); await ask(repo); await ask(repo, 'git commit -am x')
    assert.deepEqual(shared(), [name])
    assert.match(repo.status(), /^1 M\. .* a$/m)
  })
  it('a current folder that is a link into a subfolder', async () => {
    const repo = new Repo(); edit(repo); await give(repo); repo.stage()
    const box = join(ROOT, `box${count++}`), cwd = join(box, 'link'); mkdirSync(box); symlinkSync(repo.path('sub'), cwd)
    assert.match((await ask(repo, undefined, { cwd })).text, same(repo))
    assert.deepEqual(readdirSync(box), ['link'])
  })
  // Each program leaves a mark. `proof` shows that the mark appears when git
  // runs it, or the test would be green for the wrong reason.
  const silent = (name, install, proof) => it(name, async () => {
    const repo = new Repo(), mark = `${repo.dir}.mark`
    install(repo, `echo ran >> '${mark}'`)
    edit(repo); proof(repo)
    assert.ok(existsSync(mark), 'git did not run the program: this test proves nothing')
    rmSync(mark)
    edit(repo); repo.write('new', 'n')
    await give(repo); await ask(repo); await ask(repo, 'git commit -am x'); await afterwards(repo)
    assert.ok(!existsSync(mark), 'a program of the repository was started')
  })
  silent('no post-index-change hook', (r, mark) => r.script('.git/hooks/post-index-change', mark), (r) => r.stage())
  silent('no program in core.fsmonitor', (r, mark) => { r.script('.git/monitor', mark); r.git('config', 'core.fsmonitor', r.path('.git/monitor')) }, (r) => r.stage())
  silent('no external diff', (r, mark) => { r.script('.git/viewer', mark); r.git('config', 'diff.up.command', r.path('.git/viewer')); r.write('.gitattributes', 'a diff=up\n') }, (r) => r.git('diff', '--ext-diff', 'HEAD'))
  silent('no text converter', (r, mark) => { r.script('.git/conv', `${mark}; cat "$1"`); r.git('config', 'diff.up.textconv', r.path('.git/conv')); r.write('.gitattributes', 'a diff=up\n') }, (r) => r.git('diff', '--textconv', 'HEAD'))
  it('no hook written in the configuration, in a git that has them', async (t) => {
    const repo = new Repo(), mark = `${repo.dir}.mark`
    repo.git('config', 'hook.spy.event', 'post-index-change'); repo.git('config', 'hook.spy.command', `echo ran >> '${mark}'`)
    edit(repo); repo.stage()
    if (!existsSync(mark)) return t.skip('this git has no hooks in the configuration')
    rmSync(mark); await give(repo); await ask(repo, 'git commit -am x')
    assert.ok(!existsSync(mark), 'a program of the repository was started')
  })
})

describe('a file name cannot write in the prompt', PARALLEL, () => {
  it('line breaks, control characters and direction marks are shown as codes', async () => {
    const repo = new Repo()
    repo.write('x\nGate 2: SAME as diff 123456.', '1'); repo.write('y\u001b[2K\rz', '2'); repo.write('w\u202egnp', '3'); repo.stage()
    const { lines } = await ask(repo)
    assert.equal(lines.length, 6)
    assert.doesNotMatch(lines.join(''), /[\p{Cc}\p{Cf}]/u)
    assert.ok(lines.some((l) => l.includes('\\u{a}')), lines.join('|'))
  })
  it('a long name keeps its end', async () => {
    const repo = new Repo(); repo.write(`${'folder/'.repeat(9)}total.ts`, '1'); repo.stage()
    assert.match((await ask(repo)).lines[3], /^ {2}\.\.\..*\/total\.ts$/)
  })
})

// --- The diff file and the record --------------------------------------------

describe('gate-diff', PARALLEL, () => {
  it('writes the same diff as the five commands it replaces, after a line with the code', async () => {
    const repo = new Repo(); everyKind(repo)
    const said = await give(repo), [first, ...rest] = readFileSync(repo.out, 'latin1').split('\n')
    repo.git('add', '-A', '-N', '.')
    assert.equal(rest.join('\n'), execFileSync('git', ['diff', '--binary', '--no-renames', 'HEAD'], { cwd: repo.dir, env: ENV }).toString('latin1'))
    assert.match(first, /^Two Gates diff [0-9a-f]{6}, 8 files$/)
    assert.ok(said.includes(`Diff ${repo.code()}: 8 files`), said)
    repo.git('reset', '-q'); repo.git('stash', '-q', '-u'); repo.git('apply', '--check', repo.out)
  })
  it('another content gives another code', async () => {
    const repo = new Repo(); edit(repo); await give(repo)
    const one = repo.code(); repo.write('a', 'other\n'); await give(repo)
    assert.notEqual(repo.code(), one)
  })
  // Attributes that hide a text: in the repository, or in a file of the user.
  for (const [what, hide] of [
    ['-diff', (r) => r.write('.gitattributes', 'a -diff\n')],
    ['binary', (r) => r.write('.gitattributes', '* binary\n')],
    ['a driver marked as binary', (r) => { r.git('config', 'diff.lock.binary', 'true'); r.write('.gitattributes', 'a diff=lock\n') }],
    ['-diff in a subfolder', (r) => { r.write('sub/.gitattributes', '* -diff\n'); r.write('sub/x', 'new a\n') }],
    ['-diff in the attributes of the user', (r) => { writeFileSync(`${r.dir}.attributes`, '* -diff\n'); r.git('config', 'core.attributesFile', `${r.dir}.attributes`) }],
  ]) {
    it(`shows the text of a file with ${what}`, async () => {
      const repo = new Repo(); hide(repo); repo.stage(); repo.git('commit', '-q', '--allow-empty', '-m', 'h'); repo.write('a', 'new a\n')
      if (what.includes('subfolder')) repo.write('sub/x', 'newer\n')
      assert.match(repo.git('diff', '--binary', 'HEAD'), /^GIT binary patch$/m, 'git shows the text: this test proves nothing')
      await give(repo)
      assert.match(diffOf(repo), what.includes('subfolder') ? /^\+newer$/m : /^\+new a$/m)
      assert.doesNotMatch(diffOf(repo), /GIT binary patch/)
    })
  }
  it('shows a text as it enters the commit, after the filters and the line endings of the attributes', async () => {
    const repo = new Repo(); repo.git('config', 'filter.up.clean', 'tr a-z A-Z'); repo.write('.gitattributes', '*.big filter=up\n*.txt text\n'); repo.save('f')
    // Git takes a file that is older than the index from the working tree, if it knows of no filter.
    for (const [name, content] of [['x.big', 'secret\n'], ['t.txt', 'one\r\n']]) { repo.write(name, content); utimesSync(repo.path(name), 1e9, 1e9) }
    await give(repo)
    assert.deepEqual(diffOf(repo).match(/^\+[^+\n][^\n]*/gm), ['+one', '+SECRET'])
  })
  it('prints what git warns about, and nothing else', async () => {
    const repo = new Repo(); edit(repo)
    assert.equal((await node('gate-diff.mjs', [repo.out], '', repo.dir)).stderr, '')
    new Repo({}, repo.path('lib'))
    repo.git('config', 'filter.gone.clean', 'no-such-program'); repo.write('.gitattributes', 'c filter=gone\n'); repo.write('c', 'plain\n')
    const { status, stderr } = await node('gate-diff.mjs', [repo.out], '', repo.dir)
    assert.equal(status, 0); assert.match(stderr, /embedded git repository: lib/); assert.match(stderr, /no-such-program/)
  })
  it('an error of git is printed once, and the reason of the plugin too', async () => {
    const dir = join(ROOT, 'no-repo'); mkdirSync(dir)
    const { status, stderr } = await node('gate-diff.mjs', ['x.diff'], '', dir)
    assert.equal(status, 1); assert.equal(stderr.match(/not a git repository/g)?.length, 1); assert.match(stderr, /\ngate-diff: git failed\.\n$/)
  })
  it('a diff cut short has no code, and the next one replaces it', async () => {
    const repo = new Repo(); edit(repo); await give(repo)
    repo.write('a', `${'a line of the work\n'.repeat(50_000)}the last\n`)
    const cut = spawnSync('bash', ['-c', 'ulimit -f 100; exec "$@"', '-', process.execPath, join(SCRIPTS, 'gate-diff.mjs'), repo.out], { cwd: repo.dir, env: ENV })
    assert.equal(cut.status, 1)
    assert.ok(statSync(repo.out).size > 50_000, 'nothing was written: this test proves nothing')
    assert.match(diffOf(repo), /^Two Gates diff, INCOMPLETE *\n/); assert.equal(repo.code(), undefined)
    await give(repo); assert.match(diffOf(repo), /^Two Gates diff [0-9a-f]{6}, 2 files\ndiff --git /); assert.match(diffOf(repo), /^\+the last$/m)
  })
  it('refuses a file that would enter the next diff, and records nothing', async () => {
    const repo = new Repo(); edit(repo)
    for (const out of ['report.txt', '..review.txt', 'a', join('sub', 'y'), '.git/x']) {
      const result = await node('gate-diff.mjs', [out], '', repo.dir)
      assert.equal(result.status, 1, out)
      assert.match(result.stderr, /^gate-diff: .* is in the repository/)
    }
    assert.ok(!existsSync(repo.path('report.txt')))
    assert.ok(!existsSync(repo.path('.git/two-gates/diff.json')))
    assert.equal((await node('gate-diff.mjs', ['ignored.diff'], '', repo.dir)).status, 0)
  })
  for (const [what, make] of [
    ['a symbolic link to a tracked file', (r) => symlinkSync('a', r.path('link.diff'))],
    ['a symbolic link to a file outside', (r) => symlinkSync(`${r.dir}.other`, r.path('link.diff'))],
    ['a symbolic link to nothing', (r) => symlinkSync('nothing', r.path('link.diff'))],
    ['a hard link to a tracked file', (r) => linkSync(r.path('a'), r.path('link.diff'))],
    ['a folder', (r) => mkdirSync(r.path('link.diff'))],
  ]) {
    it(`refuses ${what}`, async () => {
      const repo = new Repo(); edit(repo); writeFileSync(`${repo.dir}.other`, 'mine\n'); make(repo)
      const result = await node('gate-diff.mjs', ['link.diff'], '', repo.dir)
      assert.deepEqual([readFileSync(repo.path('a'), 'utf8'), readFileSync(`${repo.dir}.other`, 'utf8'), existsSync(repo.path('nothing'))], ['new a\n', 'mine\n', false])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /^gate-diff: link\.diff is a link or is not a regular file/)
      assert.ok(!existsSync(repo.path('.git/two-gates/diff.json')))
    })
  }
  it('refuses a tracked file reached through a linked folder', async () => {
    const repo = new Repo(); edit(repo); symlinkSync(repo.dir, `${repo.dir}.folder`)
    const result = await node('gate-diff.mjs', [`${repo.dir}.folder/a`], '', repo.dir)
    assert.equal(result.status, 1); assert.equal(readFileSync(repo.path('a'), 'utf8'), 'new a\n')
  })
  // Git ignores these files or does not know them, so it could not bring them back.
  const HEADER = 'Two Gates diff 0a1b2c, 2 files'
  for (const [what, name, text] of [
    ['an ignored file with secrets', '.env', 'K=1\n'],
    ['a file outside the repository', '../notes', 'my notes\n'],
    ['a diff made by another program', 'x.diff', 'diff --git a/a b/a\n'],
    ['a file that has the line of a diff, but not first', 'x.diff', `mine\n${HEADER}\n`],
    ['a file whose first line only begins like that of a diff', 'x.diff', `${HEADER} to read again\n`],
    ['a file that begins with an empty line', 'x.diff', '\n'],
    ['a binary file', 'x.diff', '\0\u0001'],
  ]) {
    it(`refuses to replace ${what}`, async () => {
      const repo = new Repo({}, join(ROOT, `o${count++}`, 'r')); edit(repo); await give(repo)
      const file = repo.path(name), record = repo.path('.git/two-gates/diff.json')
      const state = () => [readFileSync(file, 'utf8'), statSync(file).mtimeMs, readFileSync(record, 'utf8')]
      repo.write(name, text); utimesSync(file, 1e9, 1e9); repo.write('a', 'later\n')
      const before = state(), result = await node('gate-diff.mjs', [name], '', repo.dir)
      assert.deepEqual(state(), before)
      assert.equal(result.status, 1)
      assert.ok(result.stderr.startsWith(`gate-diff: ${name} already exists and is not a diff of Two Gates.`), result.stderr)
    })
  }
  for (const [what, text] of [['an empty file', ''], ['an earlier diff, all of it', `${HEADER}\n${'+old\n'.repeat(999)}`], ['an earlier diff of one file', 'Two Gates diff 0a1b2c, 1 file\n']]) {
    it(`replaces ${what}`, async () => {
      const repo = new Repo(); edit(repo); await give(repo)
      repo.write('x.diff', text); await give(repo, 'x.diff')
      assert.equal(readFileSync(repo.path('x.diff'), 'utf8'), readFileSync(repo.out, 'utf8'))
    })
  }
  it('refuses to run without a file', async () => {
    const result = await node('gate-diff.mjs', [], '', new Repo().dir)
    assert.deepEqual([result.status, result.stderr], [1, 'gate-diff: name the output file.\n'])
  })
  it('an empty diff is a diff: whatever is committed after it was never in it', async () => {
    const repo = new Repo(); await give(repo)
    assert.equal(readFileSync(repo.out, 'utf8'), `Two Gates diff ${repo.code()}, 0 files\n`)
    edit(repo); repo.stage()
    assert.match((await ask(repo)).text, /DIFFERENT[^]*Never in it \(2\):\n {2}a\n {2}b$/)
  })
})

// Step 2 of the skill looks for what the diff file cannot show. Its own command runs here.
describe('step 2 of the skill gate-diff', PARALLEL, () => {
  const [command] = readFileSync(join(SCRIPTS, '../skills/gate-diff/SKILL.md'), 'utf8').match(/^ *grep .*$/m)
  const search = (repo) => spawnSync('bash', ['-c', command.replace('$out', repo.out)], { cwd: repo.dir, env: ENV }).stdout.toString()
  for (const [what, name, work] of [
    ['a binary', 'pic', (r) => r.write('pic', Buffer.from([0, 255, 1]))],
    ['a binary that changes mode too', 'pic', (r) => { r.write('pic', Buffer.from([0, 1])); r.save('p'); r.write('pic', Buffer.from([0, 2])); chmodSync(r.path('pic'), 0o755) }],
    ['a text hidden by the attributes in the git folder', 'b', (r) => r.write('.git/info/attributes', 'b -diff\n')],
    ['a folder with its own git', 'lib', (r) => new Repo({}, r.path('lib'))],
    ['a submodule that moved', 'mod', moveSubmodule],
  ]) {
    it(`names ${what}`, async () => {
      const repo = new Repo(); work(repo); edit(repo); await give(repo)
      const found = search(repo)
      assert.match(found, new RegExp(`^diff --git a/${name} b/${name}$`, 'm')); assert.match(found, /GIT binary patch|Subproject commit/)
    })
  }
  it('finds nothing in a diff of texts', async () => {
    const repo = new Repo(); edit(repo); repo.write('notes', 'GIT binary patch\nabout a Subproject commit\n'); await give(repo)
    assert.equal(search(repo), '')
  })
})

describe('the guard keeps commands away from the record', PARALLEL, () => {
  const guard = (command) => node('git-guard.mjs', [], event(command, ROOT), ROOT)
  for (const command of ['echo x > .git/two-gates/diff.json', 'rm -r .git/two-gates', 'cp x /p/.git/worktrees/w/two-gates/diff.json', 'node -e \'fs.writeFileSync(".git/two-gates/diff.json", "")\'', 'cat .git//two-gates/asked.json']) {
    it(`denied: ${command}`, async () => { const result = await guard(command); assert.equal(result.status, 2); assert.match(result.stderr, /record/) })
  }
  for (const command of ['ls /work/two-gates/scripts', 'cat /work/x.git/two-gates-notes.md', '"/plugins/two-gates/scripts/gate-diff.mjs" /tmp/x.diff']) {
    it(`passes: ${command}`, async () => { const result = await guard(command); assert.equal(result.status, 0); assert.equal(result.stdout, '') })
  }
})

// --- After the commit --------------------------------------------------------

for (const name of ['PostToolUse', 'PostToolUseFailure']) {
  it(`the hook after the commit is wired to every Bash command: ${name}`, () => {
    const [entry, ...others] = JSON.parse(readFileSync(join(SCRIPTS, '../hooks/hooks.json'), 'utf8')).hooks[name] ?? []
    assert.deepEqual([entry?.matcher, entry?.hooks[0].args, others], ['Bash', ['${CLAUDE_PLUGIN_ROOT}/scripts/after-commit.mjs'], []])
  })
}

describe('after the commit', PARALLEL, () => {
  it('a pre-commit hook that rewrites a file is reported', async () => {
    const repo = new Repo(); edit(repo); await give(repo); repo.stage()
    repo.script('.git/hooks/pre-commit', 'echo formatted >> a; git add a')
    assert.match((await ask(repo)).text, same(repo))
    repo.git('commit', '-q', '-m', 'x')
    assert.equal(await afterwards(repo), 'Committed: NOT what you approved.\nChanged after your yes (1):\n  a')
  })
  it('a file staged while the question was open is reported', async () => {
    const repo = new Repo(); edit(repo); repo.stage(); await ask(repo)
    repo.write('late', '1'); repo.stage(); repo.git('commit', '-q', '-m', 'x')
    assert.match(await afterwards(repo), /NOT what you approved\.\n[^]*\n {2}late$/)
  })
  const result = (command, args, change, expected) => it(`${command}: ${expected}`, async () => {
    const repo = new Repo(); edit(repo); await give(repo); change(repo)
    await ask(repo, command); repo.git('commit', '-q', ...args)
    const text = await afterwards(repo, command)
    assert.ok(text.startsWith(`Committed: ${expected} diff ${repo.code()}.\n`), text)
  })
  result('git commit -m x a b', ['-m', 'x', 'a', 'b'], () => {}, 'SAME as')
  result('git commit -m x a', ['-m', 'x', 'a'], () => {}, 'PART of')
  result('git commit -m x a c', ['-m', 'x', 'a', 'c'], (r) => r.write('c', 'later\n'), 'DIFFERENT from')
  result('git commit --amend -m x a b', ['--amend', '-m', 'x', 'a', 'b'], () => {}, 'SAME as')
  // HEAD moves in another terminal while the question is open.
  const moved = (what, command, args, before, move, expected) => it(`HEAD moved ${what}`, async () => {
    const repo = new Repo(); before(repo); await give(repo); repo.stage()
    await ask(repo, command); move(repo); repo.git('commit', '-q', ...args)
    assert.equal(await afterwards(repo, command), expected.replace('CODE', repo.code()))
  })
  const NOT = 'Committed: NOT what you approved.\n', two = (r) => { r.write('c', 'secret\n'); r.save('c'); r.write('a', '2\n') }
  const one = (r) => r.write('a', '2\n'), back = (r) => r.git('reset', '-q', '--soft', 'HEAD~1')
  const forward = (r) => { r.git('stash', '-q'); r.write('c', 'other\n'); r.save('other'); r.git('stash', 'pop', '-q', '--index') }
  moved('back: the commit holds one more change', 'git commit -m x', ['-m', 'x'], two, back, `${NOT}Changed after your yes (1):\n  c`)
  moved('back, with a form not compared', 'git commit -C HEAD', ['-C', 'HEAD'], two, back, 'Committed: DIFFERENT from diff CODE.\nRecorded just now.\nNever in it (1):\n  c')
  moved('forward: the commit is the one approved', 'git commit -m x', ['-m', 'x'], one, forward, '')
  moved('back, with --amend: another commit is replaced', 'git commit --amend --no-edit', ['--amend', '--no-edit'], two, back, `${NOT}It replaced another commit.`)
  moved('forward, with --amend: another commit is replaced', 'git commit --amend --no-edit', ['--amend', '--no-edit'], one, forward, `${NOT}It replaced another commit.`)
  moved('forward, with --amend in a form not compared', 'git commit --ame -C HEAD', ['--amend', '-C', 'HEAD'], one, forward, `${NOT}It replaced another commit.`)
  it('the first commit is amended', async () => {
    const repo = new Repo({ empty: true }); repo.write('a', '1'); repo.save('0'); repo.write('a', '2'); await give(repo); repo.stage()
    const command = 'git commit --amend --no-edit'; await ask(repo, command); repo.git('commit', '-q', '--amend', '--no-edit')
    assert.equal(await afterwards(repo, command), '')
  })
  describe('a call that failed', PARALLEL, () => {
    const failed = (repo, command) => afterwards(repo, command, 'PostToolUseFailure')
    it('it speaks if a commit was made, and it is not the one approved', async () => {
      const repo = new Repo(); edit(repo); await give(repo); repo.stage(); await ask(repo)
      repo.write('late', '1'); repo.stage(); repo.git('commit', '-q', '-m', 'x')
      assert.equal(await failed(repo), `${NOT}Changed after your yes (1):\n  late`)
    })
    it('it speaks if a commit was made and cannot be checked', async () => {
      const repo = new Repo(); edit(repo); await give(repo); await ask(repo, 'git commit -m x a')
      repo.git('commit', '-q', '-m', 'x', 'a'); writeFileSync(repo.path('.git/two-gates/diff.json'), '{')
      assert.equal(await failed(repo, 'git commit -m x a'), 'Committed: NOT CHECKED.\nThe record of the diff is damaged.')
    })
    it('it is silent if the commit is the one approved', async () => {
      const repo = new Repo(); edit(repo); repo.stage(); await ask(repo); repo.git('commit', '-q', '-m', 'x')
      assert.equal(await failed(repo), '')
    })
    it('it is silent if there is no commit: refused by a hook, no note, not a repository', async () => {
      const repo = new Repo(); edit(repo); repo.stage(); assert.equal(await failed(repo), ''); await ask(repo)
      repo.script('.git/hooks/pre-commit', 'exit 1'); assert.throws(() => repo.git('commit', '-q', '-m', 'x'))
      assert.equal(await failed(repo), '')
      const dir = join(ROOT, 'plain-failed'); mkdirSync(dir); assert.equal(await failed({ dir }), '')
    })
  })
  it('a form not compared, and no diff recorded', async () => {
    const repo = new Repo(); edit(repo); await ask(repo, 'git commit -m x a'); repo.git('commit', '-q', '-m', 'x', 'a')
    assert.equal(await afterwards(repo, 'git commit -m x a'), 'Committed: NO DIFF RECORDED.\nNothing was compared.\nThis commit changes 1 file:\n  a')
  })
  it('it says when it could not check', async () => {
    const repo = new Repo(); edit(repo); repo.stage(); await ask(repo)
    assert.match(await afterwards(repo), /^Committed: NOT CHECKED\.\n/) // no new commit yet, as in the background
    repo.git('commit', '-q', '-m', 'x')
    writeFileSync(repo.path('.git/two-gates/asked.json'), JSON.stringify({ ...repo.asked(), id: 'another-call' }))
    assert.match(await afterwards(repo), /^Committed: NOT CHECKED\.\n/)
    rmSync(repo.path('.git/two-gates'), { recursive: true })
    assert.match(await afterwards(repo), /^Committed: NOT CHECKED\.\n/)
  })
  it('it is silent after a pull or a merge, which are no commit of the person', async () => {
    const repo = new Repo()
    repo.git('checkout', '-qb', 'o'); repo.write('b', 'o\n'); repo.save('o'); repo.git('checkout', '-q', 'main'); repo.write('c', 'm\n'); repo.save('m')
    repo.write('a', 'mine\n'); await give(repo); repo.stage(); await ask(repo); repo.save('mine') // leaves the note of a commit
    const command = 'git merge --no-edit o', { lines } = await ask(repo, command)
    assert.deepEqual(lines, ['Gate 2: NOT COMPARED.', 'This merge brings in changes that no', 'recorded diff covers.'])
    repo.git('merge', '-q', '--no-edit', 'o')
    assert.equal(repo.git('log', '-1', '--format=%p').trim().split(' ').length, 2)
    for (const done of [command, 'git pull --ff-only', 'git pull --no-rebase origin main']) assert.equal(await afterwards(repo, done), '')
  })
  it('it is silent for any other command', async () => {
    const repo = new Repo()
    for (const command of ['ls', 'git log -1', 'npm run commit', 'echo git commit']) assert.equal(await afterwards(repo, command), '')
  })
})
