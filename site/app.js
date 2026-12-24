// The machine: boot, replay of a recorded session, then a live terminal.
// Every text of the gate comes from data.js (a real run) or from the guard itself.
// Lines that start with "#" are the page speaking, never the plugin.
(() => {
  'use strict'
  const D = window.TWO_GATES_DATA
  const $ = (id) => document.getElementById(id)
  const screen = $('screen'), tube = $('tube'), machine = $('machine'), flash = $('flash'), lamp = $('lamp2'), aura = $('aura')
  const keyY = $('key-y'), keyN = $('key-n'), keyMode = $('key-mode'), snd = $('snd')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  const STOP = Symbol('stop')
  const VERDICT = /(NOT COMPARED|NO DIFF RECORDED|NO FILE CHANGES|DIFFERENT|SAME|PART)/
  const number = (n) => n.toLocaleString('en-US')

  let token = 0          // a new sequence cancels the one before
  let phase = 'boot'     // boot, replay, live
  let guard = null       // the real guard, once loaded
  let pending = null     // the gate box that waits for a yes or a no
  let form = null        // the live prompt
  let touched = false    // focus the input only after the visitor has used the machine
  const tally = { ask: 0, deny: 0, pass: 0 }
  const chipOf = new Map()

  // ---------- small helpers ----------
  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }
  // `code` between backticks becomes <code>; the verdict word gets its own span. All set as text.
  const rich = (node, text, verdict) => {
    text.split('`').forEach((part, i) => {
      if (i % 2) return node.append(el('code', '', part))
      if (!verdict) return node.append(part)
      part.split(VERDICT).forEach((piece, j) => node.append(j % 2 ? el('span', 'verdict', piece) : piece))
    })
    return node
  }
  const bottom = () => { screen.scrollTop = screen.scrollHeight }
  const put = (node) => {
    screen.append(node)
    while (screen.children.length > 260) screen.firstChild.remove()
    bottom()
    return node
  }
  const setLamp = (state) => { lamp.dataset.state = state; aura.dataset.state = state }
  const restart = (node, cls) => { node.classList.remove(cls); void node.offsetWidth; node.classList.add(cls) }
  const light = (on) => { keyY.classList.toggle('lit', on); keyN.classList.toggle('lit', on) }
  const press = (key) => { key.classList.add('down'); setTimeout(() => key.classList.remove('down'), 170) }
  const cursor = el('span', 'cursor')
  cursor.setAttribute('aria-hidden', 'true')

  // ---------- sound: off until the switch is pressed ----------
  let audio = null
  const tone = (freq, at, length, type = 'square', level = 0.035, to = freq) => {
    if (!audio) return
    const osc = audio.createOscillator(), gain = audio.createGain(), start = audio.currentTime + at
    osc.type = type
    osc.frequency.setValueAtTime(freq, start)
    if (to !== freq) osc.frequency.exponentialRampToValueAtTime(to, start + length)
    gain.gain.setValueAtTime(level, start)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + length)
    osc.connect(gain).connect(audio.destination)
    osc.start(start); osc.stop(start + length + 0.02)
  }
  const sound = {
    tick: () => tone(1500 + Math.random() * 500, 0, 0.018, 'square', 0.012),
    key: () => tone(190, 0, 0.05, 'triangle', 0.06, 90),
    ask: () => { tone(660, 0, 0.11); tone(880, 0.12, 0.16) },
    deny: () => { tone(150, 0, 0.3, 'sawtooth', 0.06, 70); tone(104, 0.02, 0.34, 'square', 0.035, 60) },
    pass: () => { tone(523, 0, 0.09, 'triangle', 0.06); tone(784, 0.09, 0.2, 'triangle', 0.06) },
    power: () => tone(70, 0, 0.7, 'sawtooth', 0.03, 1900),
    shut: () => tone(1400, 0, 0.3, 'sawtooth', 0.03, 50),
  }
  snd.addEventListener('click', () => {
    const on = snd.getAttribute('aria-pressed') !== 'true'
    snd.setAttribute('aria-pressed', String(on))
    try {
      if (on) { audio ??= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); sound.ask() }
      else { audio?.suspend() }
    } catch { audio = null }
  })
  const play = (name) => { if (audio && snd.getAttribute('aria-pressed') === 'true') { try { sound[name]() } catch { /* no sound */ } } }

  const fx = (kind, live) => {
    play(kind)
    if (kind === 'deny' && live) { try { navigator.vibrate?.([25, 35, 60]) } catch { /* not here */ } }
    if (reduced) return
    flash.className = 'flash'
    restart(flash, kind)
    if (kind === 'deny') { restart(machine, 'jolt'); restart(tube, 'glitch') }
  }

  // ---------- what the gate shows ----------
  function gateBox(answer, mark) {
    const box = el('div', 'gate ' + answer.decision)
    const bar = el('div', 'bar')
    bar.append(el('b', '', answer.decision), el('i'))
    const body = el('div', 'body')
    box.append(bar, body)
    if (mark === 'different' || answer.lines.some((l) => /: DIFFERENT /.test(l))) box.classList.add('different')
    return { box, body }
  }

  // ---------- the guard ----------
  const loading = fetch('guard/git-guard.mjs.txt')
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.status))))
    .then((source) => { guard = window.TwoGates.makeGuard(source, { unreadable: D.noRepo[1], constants: D.constants }) })
    .catch(() => { guard = null })

  function evaluate(command) {
    if (guard) {
      try { return guard(command) } catch { /* fall through to the recorded answers */ }
    }
    const known = D.samples.find((s) => s.command === command)
    return known ? { decision: known.decision, lines: known.lines } : null
  }

  // ---------- replay ----------
  async function replay(instant) {
    const mine = ++token
    const wait = (ms) => instant ? Promise.resolve() : new Promise((resolve, reject) =>
      setTimeout(() => (mine === token ? resolve() : reject(STOP)), ms))
    const show = (kind) => { if (!instant) fx(kind, false) }
    const wasOn = !tube.classList.contains('off')
    phase = 'replay'
    keyMode.textContent = 'Skip'
    pending = null; form = null
    light(false); setLamp('idle')

    if (!instant && wasOn) {          // switch the tube off before it starts again
      play('shut'); restart(tube, 'shut')
      await wait(360)
    }
    tube.classList.remove('shut')
    screen.replaceChildren()

    const type = async (who, text, speed) => {
      const line = el('p', 'line cmd'), typed = el('span')
      line.append(el('span', 'who ' + who, who + ' > '), typed, cursor)
      put(line)
      await wait(who === 'you' ? 200 : 420)
      for (const char of text) {
        typed.textContent += char; bottom()
        if (!instant && char !== ' ') play('tick')
        await wait(speed)
      }
      await wait(300)
    }

    await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, 2500))])
    if (mine !== token) throw STOP
    tube.classList.remove('off')
    if (!instant) {
      play('power'); restart(tube, 'on')
      await wait(950)
    }
    put(el('p', 'line boot', `TWO GATES ${D.source.version}`))
    await wait(220)
    const bar = put(el('p', 'line boot', 'git-guard.mjs [     ]'))
    for (let i = 1; i <= 5; i++) {
      bar.textContent = `git-guard.mjs [${'#'.repeat(i)}${' '.repeat(5 - i)}]`
      await wait(80)
    }
    bar.textContent += guard ? ` ${number(D.source.guardLines)} lines` : ' not loaded'
    await wait(240)
    put(el('p', 'line boot', guard ? 'guard: live' : 'guard: recorded answers only'))
    await wait(240)
    put(el('p', 'line boot', `replay: a session at ${D.source.commit}`))
    await wait(650)

    let last = null
    for (const step of D.steps) {
      if (step.t === 'note') {
        put(el('p', 'line note', step.text))
        await wait(520)
      } else if (step.t === 'cmd' && step.who === 'claude') {
        await type('claude', step.text, 17)
      } else if (step.t === 'cmd') {           // the person answers the gate
        await wait(1100)
        if (!instant) { press(step.key === 'y' ? keyY : keyN); play('key') }
        await type('you', step.text, 120)
        light(false)
        last?.classList.remove('waiting')
        setLamp('idle')
      } else if (step.t === 'out') {
        if (step.tone === 'pass') { setLamp('pass'); show('pass') }
        for (const text of step.lines) { put(el('p', 'line out ' + (step.tone ?? ''), text)); await wait(100) }
        await wait(480)
      } else if (step.t === 'gate') {
        const { box, body } = gateBox(step, step.mark)
        put(box)
        last = box
        setLamp(step.decision); show(step.decision)
        if (step.decision === 'ask') { box.classList.add('waiting'); light(true) }
        for (const text of step.lines) { body.append(rich(el('p', 'line'), text, true)); bottom(); await wait(170) }
        await wait(step.decision === 'deny' ? 1300 : 400)
      }
    }
    cursor.remove()
    goLive()
  }

  // ---------- live ----------
  function goLive() {
    phase = 'live'
    keyMode.textContent = 'Replay'
    put(el('p', 'line note', guard
      ? '# your turn. Try to get a push through'
      : '# your turn. Pick a command below'))
    prompt()
  }

  function prompt() {
    form = el('form', 'line live')
    const label = el('label', 'who you', 'you > ')
    const input = el('input')
    Object.assign(input, { id: 'cmd', type: 'text', autocomplete: 'off', spellcheck: false, maxLength: 240, enterKeyHint: 'send' })
    input.setAttribute('autocapitalize', 'none')
    input.setAttribute('autocorrect', 'off')
    input.setAttribute('aria-label', pending ? 'Yes or no' : 'A git command')
    input.placeholder = pending ? 'y or n' : 'git push --force'
    label.htmlFor = 'cmd'
    form.append(label, input)
    form.addEventListener('submit', (event) => { event.preventDefault(); submit(input.value) })
    input.addEventListener('input', () => play('tick'))
    put(form)
    if (touched) input.focus({ preventScroll: true })
  }

  function echo(text) {
    const line = el('p', 'line cmd')
    line.append(el('span', 'who you', 'you > '), text)
    form?.remove(); form = null
    put(line)
  }
  const say = (text) => put(el('p', 'line after', text))

  function submit(raw) {
    const text = raw.trim()
    if (!text || phase !== 'live') return
    echo(text)
    if (pending) {
      const yes = /^y/i.test(text)
      press(yes ? keyY : keyN)
      return settle(yes)
    }
    // two words that belong to the page, not to the guard
    if (text === 'clear') { screen.replaceChildren(); setLamp('idle'); return prompt() }
    if (text === 'help') {
      say('# type any shell command')
      say('# you get the answer of the guard:')
      say('# ask, deny, or nothing at all')
      say('# nothing runs here')
      say('# clear empties the screen')
      return prompt()
    }
    const answer = evaluate(text)
    if (!answer) {
      say('# recorded answers only here: pick a command below')
      return prompt()
    }
    tally[answer.decision]++
    $('n-' + answer.decision).textContent = tally[answer.decision]
    const chip = chipOf.get(text)
    if (chip) chip.dataset.result = answer.decision
    if (answer.decision === 'pass') {
      setLamp('pass'); play('pass')
      say('# no answer: the guard lets this one through')
      return prompt()
    }
    const { box, body } = gateBox(answer)
    for (const line of answer.lines) body.append(rich(el('p', 'line'), line, true))
    put(box)
    setLamp(answer.decision); fx(answer.decision, true)
    if (answer.decision === 'ask') { pending = box; box.classList.add('waiting'); light(true) }
    prompt()
  }

  function settle(yes) {
    pending.classList.remove('waiting')
    pending = null
    light(false)
    setLamp(yes ? 'pass' : 'idle')
    if (yes) fx('pass', true); else play('key')
    say(yes ? '# yes: on a real machine git would run now. Here nothing runs' : '# no: nothing runs')
    prompt()
  }

  const run = (sequence) => sequence.catch((error) => { if (error !== STOP) throw error })

  // ---------- controls ----------
  keyMode.addEventListener('click', () => { touched = true; play('key'); run(replay(phase !== 'live')) })
  for (const [key, yes] of [[keyY, true], [keyN, false]]) {
    key.addEventListener('click', () => {
      touched = true
      play('key')
      if (phase !== 'live' || !pending) return
      echo(yes ? 'yes' : 'no')
      settle(yes)
    })
  }
  screen.addEventListener('click', () => { touched = true; form?.querySelector('input').focus({ preventScroll: true }) })

  const chips = $('chips')
  for (const command of D.samples.map((s) => s.command)) {
    const item = el('li'), chip = el('button', 'chip', command)
    chip.type = 'button'
    chipOf.set(command, chip)
    chip.addEventListener('click', async () => {
      touched = true
      if (phase !== 'live') await run(replay(true))
      if (pending) { echo('no'); settle(false) }
      const mine = ++token
      const input = form.querySelector('input')
      input.value = ''
      machine.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
      for (const char of command) {
        if (mine !== token) return
        input.value += char
        if (char !== ' ') play('tick')
        if (!reduced) await new Promise((resolve) => setTimeout(resolve, 16))
      }
      if (mine === token) submit(command)
    })
    item.append(chip)
    chips.append(item)
  }

  // ---------- the rest of the page ----------
  const fill = (id, lines) => rich($(id), (lines ?? []).join('\n'), false)
  fill('a-same', D.steps.find((s) => s.mark === 'same')?.lines)
  fill('a-different', D.steps.find((s) => s.mark === 'different')?.lines)
  fill('a-not', D.noRepo)
  fill('a-deny', (D.samples.find((s) => s.command.includes('--no-verify')) ?? D.samples.find((s) => s.decision === 'deny')).lines)
  $('f-tests').textContent = number(D.source.tests)
  $('f-lines').textContent = number(D.source.guardLines)
  $('plate-v').textContent = D.source.version
  for (const [strong, rest] of [[`v${D.source.version}`, ''], [number(D.source.tests), ' tests'], ['MIT', ''], ['Linux', '']]) {
    const fact = el('li')
    fact.append(el('b', '', strong), rest)
    $('facts').append(fact)
  }

  // the figures count up the first time they are seen
  if (!reduced && 'IntersectionObserver' in window) {
    const seen = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        seen.unobserve(entry.target)
        const node = entry.target, end = Number(node.textContent.replace(/,/g, '')), began = performance.now()
        const frame = (now) => {
          const t = Math.min(1, (now - began) / 900)
          node.textContent = number(Math.round(end * (1 - Math.pow(1 - t, 3))))
          if (t < 1) requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }
    }, { threshold: 0.6 })
    for (const id of ['f-tests', 'f-lines']) seen.observe($(id))
  }

  loading.then(() => {
    const caption = $('caption')
    caption.append(el('b', '', 'What you watched is a real session. '), `It was captured from the hooks at commit ${D.source.commit}. `)
    caption.append(guard
      ? `What you type now goes to the real git-guard.mjs: the same ${number(D.source.guardLines)} lines as in the repository, running in this page. ` +
        (D.source.sameAnswers ? `Checked against the plugin's own test suite: ${D.source.sameAnswers} commands, ${D.source.sameAnswers} identical answers. ` : '') +
        'Nothing you type runs or leaves the page. A browser has no repository, so a commit here gets NOT COMPARED.'
      : 'The live guard could not be loaded here, so the commands above show recorded answers.')
  })

  const copy = $('copy')
  copy.addEventListener('click', async () => {
    const text = $('install-text').textContent.replace(/^\$ /gm, '')
    try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied' }
    catch { copy.textContent = 'Copy failed: select the text above' }
    setTimeout(() => { copy.textContent = 'Copy the two commands' }, 2200)
  })

  document.fonts?.ready.then(bottom)
  addEventListener('resize', bottom)
  run(replay(reduced))
})()
