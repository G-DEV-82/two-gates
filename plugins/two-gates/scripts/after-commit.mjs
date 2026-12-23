#!/usr/bin/env node
// after-commit: runs after every Bash command (PostToolUse) and looks only at
// `git commit`. The guard answers before the commit, so it cannot see what a
// pre-commit hook changes, or a file staged while the question was open.
//
// If the guard compared the commit, this speaks only when the real one is not
// the one approved. If it did not, this compares the real commit with the
// recorded diff and always says the result. It can only report.

import { readFileSync } from 'node:fs'
import { between, committed, describe, load, loadDiff, names, openRepo, why } from './changes.mjs'

function check(event) {
  const notChecked = (reason) => ['Committed: NOT CHECKED.', reason]
  try {
    const repo = openRepo(event.cwd)
    const asked = load(repo, 'asked.json')
    if (!asked || asked.id !== event.tool_use_id) return notChecked('The note of the guard is missing.')
    if (asked.head === repo.head) return notChecked('There is no new commit yet.')
    const real = committed(repo, asked.head)
    if (!asked.list) return describe('Committed', loadDiff(repo), real)
    const differ = between(asked.list, real)
    return differ.length ? ['Committed: NOT what you approved.', ...names(`Changed after your yes (${differ.length})`, differ)] : []
  } catch (error) {
    return notChecked(why(error))
  }
}

const event = JSON.parse(readFileSync(0, 'utf8'))
if (/^\s*git\s+commit(\s|$)/.test(event.tool_input?.command ?? '')) {
  const lines = check(event)
  if (lines.length) process.stdout.write(JSON.stringify({ systemMessage: lines.join('\n') }))
}
