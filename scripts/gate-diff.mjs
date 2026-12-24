#!/usr/bin/env node
// gate-diff: writes the complete diff of the working tree for gate 2, and
// records it, so that git-guard can compare the commit with it.
//
//   gate-diff.mjs <output-file>
//
// The diff and the record come from the same temporary index, so they cannot
// disagree. The first line of the file is the code that the prompt shows again.
// What git warns about goes to standard error.

import { closeSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { codeOf, files, MERGE, openRepo, save, staged } from './changes.mjs'

function fail(reason) {
  process.stderr.write(`gate-diff: ${reason}\n`)
  process.exit(1)
}

// A file that git would pick up becomes part of the next diff.
function wouldEnter(repo, out) {
  const inside = relative(repo.top, out)
  if (inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return false
  try { repo.git(['check-ignore', '-q', '--', out]) } catch { return true }
  return false
}

// Git cannot bring back a file that it ignores or does not know. So one that
// exists is replaced only if it is empty or an earlier diff, and it is not
// emptied before that is known.
function openOutput(out, exists) {
  const file = openSync(out, exists ? 'r+' : 'wx+')
  const start = Buffer.alloc(64)
  const length = readSync(file, start, 0, start.length, 0)
  const [first] = start.toString('latin1', 0, length).split('\n')
  if (length && !/^Two Gates diff( [0-9a-f]{6}, \d+ files?|, INCOMPLETE *)$/.test(first)) throw new Error(`${process.argv[2]} already exists and is not a diff of Two Gates. Choose another place.`)
  ftruncateSync(file)
  return file
}

try {
  if (!process.argv[2]) fail('name the output file.')
  const given = resolve(process.argv[2])
  // Writing to a link would replace the file behind it, which may be tracked.
  const old = lstatSync(given, { throwIfNoEntry: false })
  if (old && (!old.isFile() || old.nlink > 1)) fail(`${process.argv[2]} is a link or is not a regular file. Choose another place.`)
  const out = join(realpathSync(dirname(given)), basename(given))
  const repo = openRepo(process.cwd(), 10 * 60_000, 'inherit')
  if (wouldEnter(repo, out)) fail(`${process.argv[2]} is in the repository and is not ignored by git. Choose another place.`)
  const list = staged(repo, '-A', (changes, writePatch) => {
    const file = openOutput(out, Boolean(old))
    // The code comes last: a diff cut short must not have one.
    const first = `Two Gates diff ${codeOf(changes)}, ${files(changes.length)}`
    writeSync(file, `${'Two Gates diff, INCOMPLETE'.padEnd(first.length)}\n`)
    writePatch(file)
    writeSync(file, first, 0)
    closeSync(file)
  })
  save(repo, 'diff.json', { code: codeOf(list), at: Date.now(), head: repo.head, list })
  console.log(`Diff ${codeOf(list)}: ${files(list.length)}, written to ${out}`)
  if (repo.merging) console.log(MERGE.join(' '))
} catch (error) {
  fail(error.status ? 'git failed.' : error.message) // git has already said why
}
