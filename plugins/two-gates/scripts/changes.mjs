// changes: is what enters a commit the same as the diff the person was given?
// Used by `gate-diff.mjs`, `git-guard.mjs` and `after-commit.mjs`.
//
// A list of changes has one line per path, with the old and new mode and the
// old and new hash. The hash of the tree alone is not enough: when HEAD moves
// on the same file the tree stays equal, but the commit undoes the other change.
//
// Nothing here touches the index, the objects or the files of the repository,
// and no hook or monitor of the repository is started. Its clean filters are,
// as in any `git add`: without them the hashes would be wrong.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Switched off in every git command. The second line is for hooks written in the
// configuration, which recent versions of git have and `core.hooksPath` does not cover.
const NO_PROGRAMS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'hook.post-index-change.enabled=false',
  '-c', 'core.fsmonitor=false',
]
const RAW = ['-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none']
const PATCH = ['-p', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
const ELSEWHERE = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/

// --- Reading the repository --------------------------------------------------

export function openRepo(cwd, limit = 5000) { // the hook has 10 seconds
  if (Object.keys(process.env).some((name) => ELSEWHERE.test(name))) throw new Error('the environment names another repository')
  const end = Date.now() + limit
  const git = (args, { env, at = cwd, to = 'pipe' } = {}) => execFileSync('git', [...NO_PROGRAMS, ...args], {
    cwd: at, env: { ...process.env, ...env }, input: '', stdio: ['pipe', to, 'pipe'],
    timeout: Math.max(1, end - Date.now()), killSignal: 'SIGKILL', maxBuffer: 2 ** 30,
  })
  const read = (...args) => git(args).toString().replace(/\n$/, '')
  const [top, ...inside] = read('rev-parse', '--show-toplevel', '--git-path', 'index', '--git-path', 'objects', '--git-path', 'two-gates').split('\n')
  const [index, objects, folder] = inside.map((path) => resolve(cwd, path))
  let head
  try { head = read('rev-parse', '-q', '--verify', 'HEAD^{commit}') } catch { head = read('hash-object', '-t', 'tree', '--stdin') } // the empty tree
  return { git, top, index, objects, folder, head }
}

// In the order of git, by path. Names are kept as bytes (latin1), so that two of
// them can never look equal.
function parse(raw) {
  const parts = raw.toString('latin1').split('\0')
  return parts.flatMap((part, i) => (i % 2 ? [`${parts[i - 1]}\t${part}`] : []))
}
const pathOf = (change) => change.slice(change.indexOf('\t') + 1)

// What the index contains against HEAD, after `git add <add>` on a copy of it.
export function staged(repo, add, use = () => {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'two-gates-'))
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index'), GIT_OBJECT_DIRECTORY: join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.objects }
    mkdirSync(env.GIT_OBJECT_DIRECTORY)
    if (existsSync(repo.index)) {
      // The copy keeps its time: git compares it with the time of each file to
      // find those edited in the same instant as the last `git add`.
      const time = Math.floor(statSync(repo.index).mtimeMs / 1000)
      copyFileSync(repo.index, env.GIT_INDEX_FILE)
      utimesSync(env.GIT_INDEX_FILE, time, time)
    }
    if (add) repo.git(['add', add], { env, at: repo.top })
    if (repo.git(['ls-files', '-u'], { env, at: repo.top }).length) throw new Error('there are conflicts')
    const diff = (options, to) => repo.git(['diff-index', '--cached', '--ita-invisible-in-index', ...options, repo.head], { env, to })
    const list = parse(diff(RAW))
    // `git commit -a` leaves out a submodule hidden by this setting, `git add -u` does not.
    if (add === '-u' && list.some((change) => /^:(\d+ )?160000 /.test(change)) &&
      repo.git(['config', '--default', 'none', '--get', 'diff.ignoreSubmodules']).toString() !== 'none\n') throw new Error('a submodule may be left out')
    use(list, (to) => diff(PATCH, to))
    return list
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
export const committed = (repo, from) => parse(repo.git(['diff-tree', ...RAW, from, repo.head]))

// --- The record, in `.git/two-gates/` ----------------------------------------

export const codeOf = (list) => createHash('sha256').update(list.join('\0')).digest('hex').slice(0, 6)

export function save(repo, name, data) {
  mkdirSync(repo.folder, { recursive: true })
  const file = join(repo.folder, name)
  writeFileSync(`${file}.new`, JSON.stringify(data))
  renameSync(`${file}.new`, file)
}
export function load(repo, name) {
  const file = join(repo.folder, name)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}
export function loadDiff(repo) {
  const record = load(repo, 'diff.json')
  if (record && codeOf(record.list) !== record.code) throw new Error('the record is damaged')
  return record
}

// --- What the person reads: at most 40 characters a line ---------------------

export const files = (n) => `${n} file${n === 1 ? '' : 's'}`

export function names(title, changes) {
  if (!changes.length) return []
  const shown = changes.slice(0, 3).map((change) => {
    const text = Buffer.from(pathOf(change), 'latin1').toString()
    const name = [...text.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`)]
    return `  ${name.length > 38 ? `...${name.slice(-35).join('')}` : name.join('')}`
  })
  return [`${title}:`, ...shown, ...(changes.length > 3 ? [`  and ${changes.length - 3} more`] : [])]
}

function age(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} days ago`
}

// The only place that writes SAME: two complete lists, line by line.
export function describe(title, record, now) {
  if (!now.length) return [`${title}: NO FILE CHANGES.`]
  if (!record) return [`${title}: NO DIFF RECORDED.`, 'Nothing was compared.', ...names(`This commit changes ${files(now.length)}`, now)]
  const { code, list } = record
  const given = new Set(list), givenPaths = new Set(list.map(pathOf)), nowPaths = new Set(now.map(pathOf))
  const other = now.filter((change) => !given.has(change))
  const changed = other.filter((change) => givenPaths.has(pathOf(change)))
  const never = other.filter((change) => !givenPaths.has(pathOf(change)))
  const left = list.filter((change) => !nowPaths.has(pathOf(change)))
  const leftOut = names(`Left out (${left.length})`, left)
  if (other.length) {
    return [
      `${title}: DIFFERENT from diff ${code}.`, `Recorded ${age(record.at)}.`,
      ...names(`Changed after it (${changed.length})`, changed), ...names(`Never in it (${never.length})`, never), ...leftOut,
    ]
  }
  const ask = `Is ${code} the diff you read?`
  if (left.length) return [`${title}: PART of diff ${code}.`, `${now.length} of ${files(list.length)}, recorded ${age(record.at)}.`, ...leftOut, ask]
  return [`${title}: SAME as diff ${code}.`, `${files(now.length)}, recorded ${age(record.at)}.`, ask]
}

// The names of what differs between the approved commit and the real one.
export function between(approved, real) {
  const a = new Set(approved), b = new Set(real)
  const differ = [...approved.filter((change) => !b.has(change)), ...real.filter((change) => !a.has(change))]
  return [...new Map(differ.map((change) => [pathOf(change), change])).values()]
}

export const why = (error) => (error.code === 'ETIMEDOUT' ? 'Git took more than 5 seconds.' : 'The changes could not be read.')
