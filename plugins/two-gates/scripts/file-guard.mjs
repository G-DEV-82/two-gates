#!/usr/bin/env node
// file-guard: keeps the gate from being taken apart by the session it guards.
//
// git-guard sees commands, not file edits. Without this hook a session could
// switch the gate off by editing `.claude/settings.json` or a git hook. It runs
// before every Edit, Write and NotebookEdit (PreToolUse) and denies the write
// when the file is one of those that make up the gate.
//
// To protect more files, list them in `.claude/protected-paths.txt` in your
// project: one path per line, relative to the project root, `dir/**` for a
// whole directory, `#` for comments.
//
// It can also be asked directly, and exits 2 if the path is protected:
//   node file-guard.mjs --check <path>
//
// Writes made by a shell command are not seen here. See "Limits" in the README.
// Like git-guard, it denies whatever it cannot read. No dependencies.

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const PROJECT_ROOT = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd())
const USER_CONFIG = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const EXTRA_LIST = '.claude/protected-paths.txt'

const PROTECTED = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks/**',
  EXTRA_LIST,
  '.githooks/**',
  '.husky/**',
]

function extraPaths() {
  const file = join(PROJECT_ROOT, EXTRA_LIST)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

// The path with symbolic links resolved, also when the file does not exist yet.
function realPath(path) {
  let existing = path
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  return join(realpathSync(existing), relative(existing, path))
}

// Compared in lower case: on macOS and Windows `.GIT/config` is `.git/config`.
function matches(root, path, rules) {
  const inside = relative(root, path).replaceAll('\\', '/')
  if (inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return null
  const name = inside.toLowerCase()
  return rules.find((rule) => {
    const r = rule.replace(/^\.\//, '').toLowerCase()
    if (r === '**') return true
    return r.endsWith('/**') ? name === r.slice(0, -3) || name.startsWith(r.slice(0, -2)) : name === r
  }) ?? null
}

// The rule that protects this path, or null.
function protectedBy(path) {
  const plain = resolve(PROJECT_ROOT, path)
  const rules = [...PROTECTED, ...extraPaths()]
  for (const [root, target] of [[PROJECT_ROOT, plain], [realPath(PROJECT_ROOT), realPath(plain)]]) {
    if (target.replaceAll('\\', '/').toLowerCase().split('/').includes('.git')) return '.git/**'
    const rule = matches(root, target, rules)
    if (rule) return rule
    if (matches(USER_CONFIG, target, ['settings.json'])) return 'user settings.json'
    if (process.env.CLAUDE_PLUGIN_ROOT && matches(process.env.CLAUDE_PLUGIN_ROOT, target, ['**'])) return 'this plugin'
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

function check(paths) {
  for (const path of paths) {
    const rule = protectedBy(path)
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
  check(paths)
  process.exit(0)
}

try {
  main()
} catch (error) {
  deny(`file-guard: internal error (${error?.message ?? error}). Denied by design.`)
}
