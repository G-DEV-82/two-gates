#!/usr/bin/env node
// gate-diff: writes the complete diff of the working tree for gate 2, and
// records it, so that git-guard can compare the commit with it.
//
//   gate-diff.mjs <output-file>
//
// The diff and the record come from the same temporary index, so they cannot
// disagree. The first line of the file is the code that the prompt shows again.

import { closeSync, lstatSync, openSync, realpathSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { codeOf, files, openRepo, save, staged } from './changes.mjs'

function fail(reason) {
  process.stderr.write(`gate-diff: ${reason}\n`)
  process.exit(1)
}

// A file that git would pick up becomes part of the next diff.
function wouldEnter(repo, out) {
  const inside = relative(repo.top, out)
  if (inside.startsWith('..') || isAbsolute(inside)) return false
  try { repo.git(['check-ignore', '-q', '--', out]) } catch { return true }
  return false
}

try {
  if (!process.argv[2]) fail('name the output file.')
  const given = resolve(process.argv[2])
  // Writing to a link would replace the file behind it, which may be tracked.
  const old = lstatSync(given, { throwIfNoEntry: false })
  if (old && (!old.isFile() || old.nlink > 1)) fail(`${process.argv[2]} is a link or is not a regular file. Choose another place.`)
  const out = join(realpathSync(dirname(given)), basename(given))
  const repo = openRepo(process.cwd(), 10 * 60_000)
  if (wouldEnter(repo, out)) fail(`${process.argv[2]} is in the repository and is not ignored by git. Choose another place.`)
  const list = staged(repo, '-A', (changes, writePatch) => {
    const file = openSync(out, 'w')
    writeSync(file, `Two Gates diff ${codeOf(changes)}, ${files(changes.length)}\n`)
    writePatch(file)
    closeSync(file)
  })
  save(repo, 'diff.json', { code: codeOf(list), at: Date.now(), list })
  console.log(`Diff ${codeOf(list)}: ${files(list.length)}, written to ${out}`)
} catch (error) {
  fail(error.stderr?.toString().trim() || error.message)
}
