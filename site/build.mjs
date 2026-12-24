#!/usr/bin/env node
// Builds the mini site of Two Gates into a folder that GitHub Pages can serve.
//
//   node site/build.mjs [output folder, default _site]
//
// The page shows only what the plugin really says, so nothing here is written
// by hand. The build:
//   1. copies the page and the real git-guard.mjs, unchanged;
//   2. checks that the guard run inside a page answers every command of the
//      test suite exactly as the guard run by Node, and stops if one differs;
//   3. runs a short session in a throwaway repository with the real hooks and
//      writes what they said to data.js.
// It needs node and git, no network and no dependencies. It never touches the
// repository it is run from, except for one temporary file in tests/.

import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const site = dirname(fileURLToPath(import.meta.url))
const repo = resolve(site, '..')
const out = resolve(process.argv[2] ?? '_site')
const stop = (reason) => { console.error(`site/build.mjs: ${reason}`); process.exit(1) }
const scripts = join(repo, 'scripts')
const guardFile = join(scripts, 'git-guard.mjs')

// --- 1. The page and the guard -------------------------------------------------

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'guard'), { recursive: true })
for (const name of ['index.html', 'app.js', 'guard-runner.js', 'fonts']) cpSync(join(site, name), join(out, name), { recursive: true })
// A .txt name, so that no server tries to run it. The content is byte for byte the guard.
cpSync(guardFile, join(out, 'guard/git-guard.mjs.txt'))
const guardSource = readFileSync(guardFile, 'utf8')

// --- 2. The guard in a page answers like the guard in Node ---------------------

// The commands come from the test suite itself: a copy of it where `denied`,
// `passes` and `asks` collect their commands instead of running them.
function commandsOfTheTests() {
  const tests = join(repo, 'tests')
  let text = readFileSync(join(tests, 'guards.test.mjs'), 'utf8')
  const swap = (from, to) => {
    if (!from.test(text)) stop('tests/guards.test.mjs changed shape: update commandsOfTheTests() in site/build.mjs.')
    text = text.replace(from, to)
  }
  swap(/import \{ after, describe, it \} from 'node:test'/,
    "const after = () => {}, it = () => {}, describe = (name, options, body) => { try { (typeof options === 'function' ? options : body)() } catch {} }; const COLLECTED = []")
  swap(/const each = \(check, commands\) => \{[\s\S]*?\n\}/, 'const each = (check, commands) => { COLLECTED.push(...commands) }')
  const list = join(mkdtempSync(join(tmpdir(), 'two-gates-site-')), 'commands.json')
  text += `\nimport('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(list)}, JSON.stringify(COLLECTED)))\n`
  const copy = join(tests, `.site-build-${process.pid}.mjs`)
  try {
    writeFileSync(copy, text)
    execFileSync(process.execPath, [copy], { cwd: repo, stdio: 'ignore' })
  } finally {
    rmSync(copy, { force: true })
  }
  return [...new Set(JSON.parse(readFileSync(list, 'utf8')))]
}

await import(pathToFileURL(join(site, 'guard-runner.js')).href)
const nowhere = mkdtempSync(join(tmpdir(), 'two-gates-nowhere-'))   // not a repository, like a page
const event = (command, cwd, id = 'page') => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, cwd, tool_input: { command } })
const read = (stdout) => {
  if (!stdout) return { decision: 'pass', lines: [] }
  const answer = JSON.parse(stdout).hookSpecificOutput
  return { decision: answer.permissionDecision, lines: (answer.updatedInput?.description ?? answer.permissionDecisionReason).split('\n') }
}
const inNode = (command, cwd = nowhere, id) => {
  const run = spawnSync(process.execPath, [guardFile], { cwd, input: event(command, cwd, id), encoding: 'utf8', env: { PATH: process.env.PATH } })
  if (run.status !== 0 && run.status !== 2) stop(`the guard exited with ${run.status} for: ${command}`)
  return read(run.stdout)
}
// What `changes.mjs` exports that is not a function goes to the page as it is.
const constants = Object.fromEntries(Object.entries(await import(pathToFileURL(join(scripts, 'changes.mjs')).href)).filter(([, value]) => typeof value !== 'function'))
const inPage = globalThis.TwoGates.makeGuard(guardSource, { cwd: nowhere, constants, unreadable: inNode("git commit -m 'x'").lines[1] })

const commands = commandsOfTheTests()
if (commands.length < 500) stop(`only ${commands.length} commands were collected from the tests: something is wrong.`)
const differ = commands.filter((command) => JSON.stringify(inNode(command)) !== JSON.stringify(inPage(command)))
if (differ.length) stop(`the guard in a page answers ${differ.length} of ${commands.length} commands differently from Node. The first: ${differ[0]}`)
console.log(`same answer in a page and in Node: ${commands.length} of ${commands.length} commands`)

// --- 3. What the hooks say, in a real session ---------------------------------

const work = mkdtempSync(join(tmpdir(), 'two-gates-demo-'))
const demo = join(work, 'shop')
mkdirSync(join(demo, 'src'), { recursive: true })
const diffFile = join(tmpdir(), 'run.diff')
rmSync(diffFile, { force: true })
const sh = (file, args, cwd = demo) => execFileSync(file, args, { cwd, encoding: 'utf8' }).trimEnd()
const git = (...args) => sh('git', args)
const gateDiff = () => sh(process.execPath, [join(scripts, 'gate-diff.mjs'), diffFile])
let calls = 0
const guard = (command) => { const id = `call-${++calls}`; return { id, ...inNode(command, demo, id) } }
const cart = (body) => writeFileSync(join(demo, 'src/cart.js'), `export const total = (items) => items.reduce((s, i) => s + ${body}, 0)\n`)

git('init', '-q', '-b', 'main'); git('config', 'user.email', 'dev@example.com'); git('config', 'user.name', 'Dev')
cart('i.price'); git('add', '-A'); git('commit', '-qm', 'init')

cart('i.price * i.qty')                                   // the work: a fix and its test
writeFileSync(join(demo, 'src/cart.test.js'), "import { total } from './cart.js'\n")
const firstDiff = gateDiff()                              // the diff is recorded
cart('i.price * (i.qty ?? 1)')                            // one more edit, after it
git('add', '-A')
const message = 'fix: count quantity in cart total'
const commit = `git commit -m '${message}'`
const different = guard(commit)
const secondDiff = gateDiff()
const same = guard(commit)
const committed = git('commit', '-m', message)
const afterRun = spawnSync(process.execPath, [join(scripts, 'after-commit.mjs')], { cwd: demo, encoding: 'utf8',
  input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: same.id, cwd: demo, tool_input: { command: commit } }) })
const afterCommit = afterRun.stdout ? JSON.parse(afterRun.stdout).systemMessage.split('\n') : null
const force = guard('git push --force origin main')
if (!/DIFFERENT/.test(different.lines[0]) || !/SAME/.test(same.lines[0]) || force.decision !== 'deny') {
  stop(`the session did not go as the page tells it:\n${[different, same, force].map((a) => `${a.decision}: ${a.lines.join(' / ')}`).join('\n')}`)
}

// The commands a visitor can tap. The page shows whatever the guard answers.
const samples = [
  'git push origin main', 'git push --force origin main', 'git reset --hard HEAD~1', 'git commit --no-verify -m wip',
  'cd app && git push', "bash -c 'git push'", 'git -C . push', 'git status', "echo 'git push' | sh",
  'git commit -m wip > log', 'git merge feature', 'git pull', 'find . -exec git push \\;', 'make deploy', 'rm -rf .git',
].map((command) => ({ command, ...inNode(command, demo) }))

const shown = (text) => text.replaceAll(diffFile, '/tmp/run.diff')
const readme = readFileSync(join(repo, 'README.md'), 'utf8')
const tests = Number(/\*\*Tests\*\*: (\d+)/.exec(readme)?.[1])
if (!tests) stop('the number of tests was not found in README.md.')
const data = {
  source: {
    commit: sh('git', ['rev-parse', '--short', 'HEAD'], repo),
    version: JSON.parse(readFileSync(join(repo, '.claude-plugin/plugin.json'), 'utf8')).version,
    tests,
    guardLines: guardSource.split('\n').length - 1,
    sameAnswers: commands.length,
  },
  steps: [
    { t: 'note', text: '# the work is done. Claude records the diff' },
    { t: 'cmd', who: 'claude', text: 'gate-diff.mjs /tmp/run.diff' },
    { t: 'out', lines: [shown(firstDiff)] },
    { t: 'note', text: '# then one more edit slips in' },
    { t: 'cmd', who: 'claude', text: commit },
    { t: 'gate', decision: different.decision, mark: 'different', lines: different.lines },
    { t: 'cmd', who: 'you', text: 'no', key: 'n' },
    { t: 'note', text: '# so the diff is recorded again, and reviewed again' },
    { t: 'cmd', who: 'claude', text: 'gate-diff.mjs /tmp/run.diff' },
    { t: 'out', lines: [shown(secondDiff)] },
    { t: 'cmd', who: 'claude', text: commit },
    { t: 'gate', decision: same.decision, mark: 'same', lines: same.lines },
    { t: 'cmd', who: 'you', text: 'yes', key: 'y' },
    { t: 'out', tone: 'pass', lines: committed.split('\n') },
    ...(afterCommit ? [{ t: 'out', lines: afterCommit }] : []),
    { t: 'cmd', who: 'claude', text: 'git push --force origin main' },
    { t: 'gate', decision: force.decision, lines: force.lines },
  ],
  samples,
  noRepo: inNode(commit).lines,
  constants,
}
writeFileSync(join(out, 'data.js'), '// Written by site/build.mjs from a real run of the hooks. Not edited by hand.\nwindow.TWO_GATES_DATA = ' + JSON.stringify(data, null, 2) + '\n')
for (const folder of [work, nowhere]) rmSync(folder, { recursive: true, force: true })
rmSync(diffFile, { force: true })
console.log(`site written to ${out}: commit ${data.source.commit}, ${data.steps.length} steps, ${data.samples.length} commands to try`)
