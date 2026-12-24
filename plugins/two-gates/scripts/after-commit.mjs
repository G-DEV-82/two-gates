#!/usr/bin/env node
// after-commit: runs after every Bash command, also one that failed (PostToolUse
// and PostToolUseFailure), and looks only at `git commit`. The guard answers
// before the commit, so it cannot see what a pre-commit hook changes, or a file
// staged while the question was open.
//
// If the guard compared the commit, this speaks only when the real one is not
// the one approved. If it did not, this compares the real commit with the
// recorded diff and always says the result. After a call that failed it speaks
// only if there is a new commit. It can only report.

import { readFileSync } from 'node:fs'
import { between, committed, describe, load, loadDiff, MERGE, names, openRepo, why } from './changes.mjs'

function check(event) {
  let silent = event.hook_event_name === 'PostToolUseFailure'
  const notChecked = (reason) => (silent ? [] : ['Committed: NOT CHECKED.', reason])
  try {
    const repo = openRepo(event.cwd)
    const asked = load(repo, 'asked.json')
    if (!asked || asked.id !== event.tool_use_id) return notChecked('The note of the guard is missing.')
    if (asked.head === repo.head) return notChecked('There is no new commit yet.')
    silent = false
    // The commit is compared with its own parent: HEAD can move while the question
    // is open. With --amend, with the commit that it replaces.
    const parents = (commit) => repo.read('rev-parse', `${commit}^@`)
    const own = parents(repo.head), [parent, other] = own.split('\n')
    if (asked.amend && own !== parents(asked.head)) return ['Committed: NOT what you approved.', 'It replaced another commit.']
    const real = committed(repo, asked.amend ? asked.head : parent || repo.empty)
    if (!asked.list && other && !asked.amend) return ['Committed: NOT COMPARED.', ...MERGE]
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
