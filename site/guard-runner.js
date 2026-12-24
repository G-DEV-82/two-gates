// Runs the real git-guard.mjs of Two Gates inside a web page.
//
// The file is fetched as it is in the repository. It is a Node script that
// reads one JSON event on standard input, writes its answer on standard output
// and exits. Here its three imports are replaced by small stand-ins, and
// `process` by an object that hands over the event and collects the answer.
// No line of the guard's own logic is changed.
//
// A page has no repository, so the stand-in for `changes.mjs` fails where the
// real one would run git. The guard then answers as it does on a real machine
// when it cannot read the changes: NOT COMPARED. The build checks, on every
// command of the test suite, that the answers are the same as in Node.
(function (root) {
  'use strict'

  // --- node:path, POSIX only ---
  const isAbsolute = (p) => p.startsWith('/')
  function normalize(parts) {
    const out = []
    for (const part of parts) {
      if (!part || part === '.') continue
      if (part === '..') out.pop()
      else out.push(part)
    }
    return out
  }
  function makePath(cwd) {
    const resolve = (...paths) => {
      let joined = ''
      for (let i = paths.length - 1; i >= 0 && !isAbsolute(joined); i--) if (paths[i]) joined = paths[i] + '/' + joined
      if (!isAbsolute(joined)) joined = cwd + '/' + joined
      return '/' + normalize(joined.split('/')).join('/')
    }
    const relative = (from, to) => {
      const a = normalize(resolve(from).split('/')), b = normalize(resolve(to).split('/'))
      let same = 0
      while (same < a.length && same < b.length && a[same] === b[same]) same++
      return [...a.slice(same).map(() => '..'), ...b.slice(same)].join('/')
    }
    return { isAbsolute, resolve, relative }
  }

  const EXIT = { exit: true }
  const IMPORT = /^import\s+\{([^}]*)\}\s+from\s+'([^']+)'\s*;?[ \t]*$/gm
  const EXPECTED = ['node:fs', 'node:path', './changes.mjs']

  // Returns run(command, tool) -> { decision: 'pass' | 'ask' | 'deny', lines: [...] }.
  // Throws if the file does not look like the guard this was written for.
  function makeGuard(source, options = {}) {
    const cwd = options.cwd ?? '/home/you/shop'
    const unreadable = options.unreadable ?? 'The changes could not be read.'
    const names = [], modules = []
    const body = source.replace(/^#![^\n]*/, '').replace(IMPORT, (_, list, from) => {
      modules.push(from)
      names.push(...list.split(',').map((n) => n.trim()).filter(Boolean))
      return ''
    })
    if (modules.length !== EXPECTED.length || EXPECTED.some((m) => !modules.includes(m)) || /^\s*import\s/m.test(body)) {
      throw new Error('the imports of the guard are not the expected ones')
    }
    const noRepository = () => { throw new Error('no repository in a web page') }
    const path = makePath(cwd)
    let input = ''
    const standIns = {
      readFileSync: () => input,
      ...path,
      why: () => unreadable,
      ...(options.constants ?? {}),   // what `changes.mjs` exports that is not a function, as it is
    }
    // Every function of `changes.mjs` runs git: here it fails, as it does where there is no repository.
    for (const name of names) if (!(name in standIns)) standIns[name] = noRepository
    const program = new Function('process', ...names, '"use strict";' + body)

    return function run(command, tool = 'Bash') {
      let stdout = ''
      const process = {
        env: {}, argv: [], cwd: () => cwd,
        stdout: { write: (text) => { stdout += text } },
        stderr: { write: () => {} },
        exit: () => { throw EXIT },
      }
      input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'page', cwd, tool_input: { command } })
      try {
        program(process, ...names.map((n) => standIns[n]))
      } catch (error) {
        if (error !== EXIT) throw error
      }
      if (!stdout) return { decision: 'pass', lines: [] }
      const answer = JSON.parse(stdout).hookSpecificOutput
      const text = answer.updatedInput?.description ?? answer.permissionDecisionReason
      return { decision: answer.permissionDecision, lines: text.split('\n') }
    }
  }

  root.TwoGates = { makeGuard }
})(typeof window !== 'undefined' ? window : globalThis)
