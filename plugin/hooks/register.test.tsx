import { expect, test } from 'claude-code/testing'
import { activityLines, paneOf, pendingName, progressOf } from './register'

const PANE = {
  plugin: 'benkei',
  component: 'Pane',
  requestId: 'benkei',
  props: {
    title: 'Benkei',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const IDS: Record<string, string> = { a1: 'claude', c1: 'Northwind S.L.', d1: 'General', i1: 'Acme S.A.' }

const ok = (output: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify({ output }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const fail = (stderr: string) => ({ value: { exitCode: 2, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })

type El = { type: string; props?: Record<string, unknown>; children?: unknown[] }

/**
 * A rough terminal drawing of what the hook built: a column Box stacks its children, a row Box
 * sets them side by side (`space-between` pushed to the Box's width less its padding), a Text joins
 * its strings, cut with `…` at the width it is given when it truncates (`wrap="truncate-end"`). It
 * does not wrap: any other line longer than the pane shows up as one.
 */
function draw(node: unknown, width: number): string[] {
  if (node === null || node === undefined || node === false || node === true) return []
  if (typeof node === 'string' || typeof node === 'number') return String(node).split('\n')
  if (Array.isArray(node)) return node.flatMap(n => draw(n, width))
  const el = node as El
  const kids = (el.children ?? []) as unknown[]
  const p = el.props ?? {}
  if (el.type === 'Text') {
    const lines = textOf(el).split('\n')
    if (typeof p.wrap !== 'string' || !p.wrap.startsWith('truncate')) return lines
    return lines.map(l => (l.length > width ? `${l.slice(0, width - 1)}…` : l))
  }
  const w = typeof p.width === 'number' ? p.width : width
  const padX = Number(p.paddingX ?? 0) + Number(p.paddingLeft ?? 0)
  const padRight = Number(p.paddingX ?? 0) + Number(p.paddingRight ?? 0)
  const padY = Number(p.paddingY ?? 0)
  const inner = w - padX - padRight
  let lines: string[]
  if (p.flexDirection === 'row' && p.flexWrap === 'wrap') {
    // Packed into lines as wide as the Box, as the terminal wraps a row of tags.
    const gap = Number(p.columnGap ?? 0)
    lines = ['']
    for (const piece of kids.map(k => draw(k, inner).join(''))) {
      const last = lines[lines.length - 1]!
      if (last === '') lines[lines.length - 1] = piece
      else if (last.length + gap + piece.length <= inner) lines[lines.length - 1] = last + ' '.repeat(gap) + piece
      else lines.push(piece)
    }
  } else if (p.flexDirection === 'row') {
    const cols = kids.map(k => draw(k, inner)).filter(c => c.length > 0)
    const colWidths = cols.map((c, i) => {
      const k = kids.filter(x => draw(x, inner).length > 0)[i] as El | undefined
      const fixed = typeof k?.props?.width === 'number' ? (k.props.width as number) : undefined
      return fixed ?? Math.max(...c.map(l => l.length))
    })
    const gap = Number(p.columnGap ?? 0)
    const height = Math.max(0, ...cols.map(c => c.length))
    lines = Array.from({ length: height }, (_, r) => {
      const parts = cols.map((c, i) => (c[r] ?? '').padEnd(colWidths[i]!))
      if (p.justifyContent === 'space-between' && parts.length === 2) {
        const room = Math.max(1, inner - parts[0]!.length - parts[1]!.trimEnd().length)
        return parts[0] + ' '.repeat(room) + parts[1]!.trimEnd()
      }
      return parts.join(' '.repeat(gap)).trimEnd()
    })
  } else {
    lines = kids.flatMap(k => draw(k, inner))
  }
  const blank = Array.from({ length: padY }, () => '')
  return [...blank, ...lines.map(l => ' '.repeat(padX) + l), ...blank]
}

/** Every line keeps two columns free on the left and two on the right of a pane `width` wide. */
function inMargins(drawn: string[], width: number) {
  for (const line of drawn) {
    expect(line.length <= width - 2, `past the right margin: «${line}»`).toBe(true)
    expect(line === '' || line.startsWith('  '), `no left margin: «${line}»`).toBe(true)
  }
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return ((node as El).children ?? []).map(textOf).join('')
  return ''
}

test('the pane names who, the company and the harness', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    if (args[0] === 'whoami')
      return ok({ actor: { id: 'a1', kind: 'external_agent' }, company: 'c1', department: 'd1', roles: ['factory.developer'], readOnly: false, harness: 'factory' })
    if (args[0] === 'id' && args.length === 2) return ok({ identity: { id: 'i1', name: IDS.i1 } })
    if (args[0] === 'id') return ok({ identity: { id: args[2], name: IDS[args[2] ?? ''] } })
    return fail('unknown')
  })

  await $.command.run({ command: 'panel', args: '' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /conectado/ }))?.text).toBe('● conectado')
    expect((await ui.find({ type: 'Text', text: /BENKEI/ }))?.text).toBe('▌ BENKEI · Claude Code')
    // The company and the department, with the space between them (it read "DepartamentoGeneral").
    expect((await ui.find({ type: 'Text', text: /Northwind/ }))?.text).toBe('Northwind S.L. › General')
    expect((await ui.find({ type: 'Text', text: /^\d\d:\d\d:\d\d$/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /^claude$/ }))?.text).toBe('claude')
    expect((await ui.find({ type: 'Text', text: /^ \(externo\)$/ }))?.props.color).toBe('#b9a7f5')
    expect((await ui.find({ type: 'Text', text: /^▶ factory$/ }))?.props.color).toBe('#d97757')
    await ui.unmount()
  }
})

test('a benkei of the release before says app, and the pane still shows the harness (decision 154 C)', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    if (args[0] === 'whoami')
      return ok({ actor: { id: 'a1', kind: 'external_agent' }, company: 'c1', department: 'd1', roles: ['factory.developer'], readOnly: false, app: 'factory' })
    if (args[0] === 'id' && args.length === 2) return ok({ identity: { id: 'i1', name: IDS.i1 } })
    if (args[0] === 'id') return ok({ identity: { id: args[2], name: IDS[args[2] ?? ''] } })
    return fail('unknown')
  })

  await $.command.run({ command: 'panel', args: '' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^▶ factory$/ }))?.props.color).toBe('#d97757')
  await ui.unmount()
})

/** A task of the gate as `task list` and `whoami --json` give it. */
const task = (id: string, key: string, more: Record<string, unknown> = {}) => ({ id, key, harness: 'finance', type: 'conciliacion', status: 'open', created: new Date().toISOString(), ...more })

const WHO = { actor: { id: 'a1', kind: 'external_agent' }, company: 'c1', department: 'd1', roles: ['finance.accountant'], readOnly: false, names: { agent: 'claude', company: 'Northwind S.L.', department: 'General' }, supervisors: [{ id: 'p1', name: 'Jane Roe' }] }

const show = (drawn: string[]) => (globalThis as { console?: { log: (s: string) => void } }).console?.log(`\n${drawn.join('\n')}\n`)

test('the pane is drawn in sections: the agent in two lines, the task in course, the next pending ones by title and the context', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000, tokens: 84000, percent: 42 }, rateLimits: [] } }) as never)
  const created = new Date(Date.now() - 7 * 60_000 - 5_000).toISOString()
  const inCourse = task('t-1', 'TSK-1042', { status: 'claimed', created, data: { title: 'Conciliar extracto bancario noviembre' } })
  const listed = [
    inCourse,
    ...['TSK-1043', 'TSK-1047', 'TSK-1051', 'TSK-1052', 'TSK-1058'].map((key, i) => task(`t-${i + 2}`, key, key === 'TSK-1043' ? { data: { title: 'Factura Anthropic' } } : {})),
  ]
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    if (args[0] === 'whoami') return ok({ ...WHO, harness: 'finance', task: inCourse })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    if (args[0] === 'task' && args[1] === 'list' && args.length === 2) return ok({ tasks: listed })
    return fail('unknown')
  })

  await $.command.run({ command: 'panel', args: '' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const title of ['TAREA EN CURSO', 'PENDIENTES']) expect((await ui.find({ type: 'Text', text: title }))?.text).toBe(title)
  // The agent is two lines, with no title and no labels.
  expect(await ui.find({ type: 'Text', text: 'AGENTE' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^(supervisa|permisos|harness|rol)$/ })).toBeUndefined()
  // Roles and identity are no longer sections.
  expect(await ui.find({ type: 'Text', text: /^ROLES/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /IDENTIDAD|identidad/ })).toBeUndefined()

  expect((await ui.find({ type: 'Text', text: /^claude \(externo\)/ }))?.text).toBe('claude (externo) · supervisa Jane Roe · lee+escribe')
  expect((await ui.find({ type: 'Text', text: /^claude \(externo\)/ }))?.props.wrap).toBe('truncate-end')
  expect((await ui.find({ type: 'Text', text: /^Jane Roe$/ }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /^lee/ }))?.text).toBe('lee+escribe')
  expect((await ui.find({ type: 'Text', text: /^▶ finance$/ }))?.props.color).toBe('#d97757')

  // The task in course: its key in bold, a blue pill, its title, its process and when it started.
  const key = await ui.find({ type: 'Text', text: 'TSK-1042' })
  expect(key?.props.bold).toBe(true)
  const pill = await ui.find({ type: 'Text', text: ' ◐ en curso ' })
  expect(pill?.props.color).toBe('#79b8ff')
  expect((await ui.find({ type: 'Text', text: /Conciliar/ }))?.text).toBe('Conciliar extracto bancario noviembre')
  expect((await ui.find({ type: 'Text', text: 'finance.conciliacion' }))?.props.color).toBe('#3fb950')
  expect((await ui.find({ type: 'Text', text: / · hace 7 min$/ }))).toBeTruthy()
  // The coral bar runs down the task in course, one mark per line.
  expect((await ui.find({ type: 'Text', text: /^▎/ }))?.props.color).toBe('#d97757')

  // The next three, by title (by key without one); the one in course is not pending; "3 de 5".
  expect((await ui.find({ type: 'Text', text: '3 de 5' }))?.props.color).toBe('#6e7681')
  expect((await ui.find({ type: 'Text', text: /Factura Anthropic$/ }))?.props.color).toBe('#c9d1d9')
  expect(await ui.find({ type: 'Text', text: /TSK-1043/ })).toBeUndefined()
  for (const k of ['TSK-1047', 'TSK-1051']) expect((await ui.find({ type: 'Text', text: new RegExp(`${k}$`) }))?.props.color).toBe('#c9d1d9')
  expect(await ui.find({ type: 'Text', text: /TSK-1052/ })).toBeUndefined()
  expect((await ui.findAll({ type: 'Text', text: /TSK-1042/ })).length).toBe(1)

  expect((await ui.find({ type: 'Text', text: /^42%$/ }))?.props.color).toBe('#3fb950')
  const bar = await ui.find({ type: 'Text', text: /^━+$/ })
  // The bar fills the pane less its margins: 36 of 40 columns, 42 % of them.
  expect(bar?.text).toBe('━'.repeat(36))
  expect(textOf((bar?.children ?? [])[0])).toBe('━'.repeat(15))
  expect((await ui.find({ type: 'Text', text: /84k de 200k/ }))?.text).toBe('84k de 200k tokens')

  const drawn = draw(await ui.drawn(), 40)
  show(drawn)
  inMargins(drawn, 40)
  expect(drawn.some(l => /^  ▎ TSK-1042 +◐ en curso$/.test(l)), 'the task in course, in the margins').toBe(true)
  expect(drawn).toContain('  1 Factura Anthropic')
  expect(drawn).toContain('  2 TSK-1047')
  await ui.unmount()
})

test('without a task the section says so in grey, and without a harness there are no pending ones', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [] } }) as never)
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    // A task was set, but it is closed or gone: `whoami` says `null`.
    if (args[0] === 'whoami') return ok({ ...WHO, department: undefined, names: { agent: 'claude', company: 'Northwind S.L.' }, readOnly: true, task: null })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    return fail('unknown')
  })

  await $.command.run({ command: 'panel', args: '' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Northwind/ }))?.text).toBe('Northwind S.L.')
  expect((await ui.find({ type: 'Text', text: 'sin harness' }))?.props.color).toBe('#6e7681')
  expect(await ui.find({ type: 'Text', text: /^▶/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: 'TAREA EN CURSO' }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: 'sin tarea' }))?.props.color).toBe('#6e7681')
  expect(await ui.find({ type: 'Text', text: /^▎/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'PENDIENTES' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^lee/ }))?.text).toBe('lee')
  expect((await ui.find({ type: 'Text', text: 'sin medir' }))).toBeTruthy()
  const track = await ui.find({ type: 'Text', text: /^━+$/ })
  expect(textOf((track?.children ?? [])[0])).toBe('')
  expect(textOf((track?.children ?? [])[1])).toBe('━'.repeat(36))
  const drawn = draw(await ui.drawn(), 40)
  show(drawn)
  inMargins(drawn, 40)
  await ui.unmount()
})

for (const [name, given, subtasks, pill, color] of [
  ['an open unblock of the engine: blocked', { status: 'claimed', subtasks: { total: 1, open: 1 } }, [{ id: 's-1', type: 'unblock', engine: true, status: 'open' }], ' ⏸ bloqueada ', '#e3a33a'],
  ['an open question of the engine: waiting for a person', { status: 'open', subtasks: { total: 2, open: 1 } }, [{ id: 's-1', type: 'question', engine: true, status: 'open' }], ' ⏸ esperando ', '#e3a33a'],
  ['done and waiting for its effect', { status: 'awaiting_effect' }, [], ' ⏸ esperando ', '#e3a33a'],
  ['open subtasks of the harness: still in course', { status: 'open', subtasks: { total: 3, open: 2 } }, [{ id: 's-1', type: 'unit', status: 'claimed' }], ' ◐ en curso ', '#79b8ff'],
  ['could not be read: an error', { error: 'FORBIDDEN' }, [], ' ✕ error ', '#f85149'],
] as const) {
  test(`the pill of the task in course: ${name}`, async ($, on) => {
    on('command.register', () => ({ value: { command: 'panel' } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('process.run', (_, e) => {
      const args = e.argv.slice(1, -1)
      if (args[0] === 'whoami') return ok({ ...WHO, harness: 'finance', task: 'error' in given ? { id: 't-1', ...given } : task('t-1', 'TSK-1042', given) })
      if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
      if (args[0] === 'task' && args[1] === 'list' && args[2] === '--parent') return ok({ tasks: subtasks })
      if (args[0] === 'task' && args[1] === 'list') return ok({ tasks: [] })
      return fail('unknown')
    })
    await $.command.run({ command: 'panel', args: '' } as never)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: pill }))?.props.color).toBe(color)
    if ('error' in given) expect((await ui.find({ type: 'Text', text: /FORBIDDEN/ }))?.props.color).toBe('#f85149')
    expect((await ui.find({ type: 'Text', text: 'ninguna' }))?.props.color).toBe('#6e7681')
    for (const line of draw(await ui.drawn(), 40)) expect(line.length <= 40, `wider than the pane: «${line}»`).toBe(true)
    await ui.unmount()
  })
}

test('with the server down the pane says why', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', () => fail('benkei: cannot reach the gate at http://127.0.0.1:7300'))

  await $.command.run({ command: 'panel', args: '' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /sin conexión/ }))?.props.color).toBe('#f85149')
  expect((await ui.find({ type: 'Text', text: 'SIN CONEXIÓN' }))).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: /cannot reach/ }))?.text).toBe('cannot reach the gate at http://127.0.0.1:7300')
  await ui.unmount()
})

test('a session in a role (benkei pm) shows the role in use, in the pane and in the system prompt', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [] } }) as never)
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    // In a role `whoami` answers that role alone, and says which.
    if (args[0] === 'whoami') return ok({ ...WHO, roles: ['factory.pm'], role: 'factory.pm', harness: 'factory', task: null })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    return fail('unknown')
  })
  on('prompt.compose', () => ({ sections: [{ id: 'engine', text: '…', scope: 'shared' as const }] }))

  await $.command.run({ command: 'panel', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^▶ factory › pm$/ }))?.props.color).toBe('#d97757')
  await ui.unmount()

  const who = (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })).sections.find(s => s.id === 'benkei:who')
  expect(who?.text).toContain('roles factory.pm (the role in use is factory.pm: every call is narrowed to it)')
})

test('the system prompt says who the key is, after the pane learned it', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    if (args[0] === 'whoami')
      return ok({ actor: { id: 'a1', kind: 'external_agent' }, company: 'c1', department: 'd1', roles: ['factory.developer'], readOnly: false, names: { agent: 'claude', company: 'Northwind S.L.', department: 'General' }, supervisors: [{ id: 'p1', name: 'Jane Roe' }] })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    if (args[0] === 'id') return ok({ identity: { id: args[2], name: IDS[args[2] ?? ''] } })
    return fail('unknown')
  })

  on('prompt.compose', () => ({ sections: [{ id: 'engine', text: '…', scope: 'shared' as const }] }))

  await $.command.run({ command: 'panel', args: '' } as never)
  const who = (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })).sections.find(s => s.id === 'benkei:who')

  expect(who?.scope).toBe('session')
  expect(who?.text).toContain('benkei whoami --json')
  expect(who?.text).toContain('agent claude (external_agent) of the company Northwind S.L., department General')
  expect(who?.text).toContain('selected identity none')
  expect(who?.text).toContain('its supervisor Jane Roe')
  expect(who?.text).toContain('task in course none')
})

test('progressOf says where a factory delivery is, in plain words', () => {
  const coding = progressOf({ deliveries: [{ substate: 'coding', units: { done: 1, total: 3 }, waiting: [], blocked: false }], now: [{ action: 'follow' }], waiting: [] })
  expect(coding).toEqual({ phase: 'programando', now: 'trabajando…', units: '1 de 3', yours: false })
  const lane = progressOf({ deliveries: [{ substate: 'spec', units: { done: 0, total: 0 }, waiting: [] }], now: [{ action: 'lane' }], waiting: [] })
  expect(lane).toEqual({ phase: 'especificación', now: 'te espera: elegir carril', units: undefined, yours: true })
  const asked = progressOf({ deliveries: [{ substate: 'coding', units: { done: 0, total: 2 }, waiting: [{ subject: 'lane' }] }], now: [], waiting: [] })
  expect(asked?.yours).toBe(true)
  expect(progressOf({ deliveries: [] })).toBeUndefined()
  const close = progressOf({ deliveries: [{ substate: 'done', units: { done: 2, total: 2 }, waiting: [] }], now: [{ action: 'close' }], waiting: [] })
  expect(close).toEqual({ phase: 'terminada', now: 'te espera: cerrarla', units: '2 de 2', yours: true })
  // Decision 127: the factory cuts the version; decision 128: a doubt of the pipeline is a question.
  const cut = progressOf({ deliveries: [{ substate: 'integrated', units: { done: 1, total: 1 }, waiting: [] }], now: [{ action: 'cut' }], waiting: [] })
  expect(cut).toEqual({ phase: 'integrada', now: 'preparando la versión', units: '1 de 1', yours: false })
  const doubt = progressOf({ deliveries: [{ substate: 'coding', units: { done: 0, total: 1 }, waiting: [{ type: 'factory-answer-question', status: 'open' }], blocked: true }], now: [], waiting: [] })
  expect(doubt).toEqual({ phase: 'programando', now: 'te espera: una pregunta', units: '0 de 1', yours: true })
})

test('progressOf says what a follow step runs: the session, its phase and its part', () => {
  const at = (substate: string, units = { done: 0, total: 2 }) => ({ deliveries: [{ substate, units, waiting: [] }], now: [{ action: 'follow', session: 's-1' }], waiting: [] })
  const units = [{ id: 'u-1', number: 1, module: 'home' }, { id: 'u-2', number: 2, module: 'about' }]
  const code = (phase: string | undefined, subtask = 'u-2') => ({ sessions: [{ id: 's-1', class: 'code', subtask, module: 'about', phase }], units })
  expect(progressOf(at('coding'), code('red'))?.now).toBe('pruebas de la parte 2')
  expect(progressOf(at('coding'), code('code'))?.now).toBe('programando la parte 2')
  expect(progressOf(at('coding'), code(undefined, 'u-1'))?.now).toBe('programando la parte 1')
  expect(progressOf(at('coding'), code('judging'))?.now).toBe('revisando la parte 2')
  // Without its unit's number, the module.
  expect(progressOf(at('coding'), { sessions: code('code').sessions })?.now).toBe('programando about')
  expect(progressOf(at('integrated'), { sessions: [{ id: 's-1', class: 'delivery', phase: 'integrating' }] })?.now).toBe('juntando el trabajo')
  // Not a code job: a PRD, spec or review job, told by the substate.
  const none = { sessions: [] }
  expect(progressOf(at('prd'), none)?.now).toBe('entrevista (PRD)')
  expect(progressOf(at('spec'), none)?.now).toBe('especificando')
  expect(progressOf(at('coding'), none)?.now).toBe('especificando una parte')
  expect(progressOf(at('coding', { done: 2, total: 2 }), none)?.now).toBe('revisando')
  expect(progressOf(at('changes'), none)?.now).toBe('preparando los cambios')
  // The jobs could not be read, or there is no session: no guessing.
  expect(progressOf(at('coding'))?.now).toBe('trabajando…')
  expect(progressOf({ ...at('coding'), now: [{ action: 'follow' }] }, code('red'))?.now).toBe('trabajando…')
})

test('the pane says what runs for a factory delivery in course', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const inCourse = { id: 't-7', key: 'CTX-7', harness: 'factory', type: 'factory-delivery', status: 'open', created: new Date().toISOString(), data: { title: 'Contacto' } }
  const called: string[] = []
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    if (args[0] === 'whoami') return ok({ ...WHO, harness: 'factory', task: inCourse })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    if (args[0] === 'task' && args[1] === 'list') return ok({ tasks: [inCourse] })
    if (args[0] === 'harness' && args[1] === 'call') {
      called.push(args[2]!)
      if (args[2] === 'deliveries-next-step')
        return ok({ deliveries: [{ substate: 'coding', units: { done: 1, total: 3 }, waiting: [] }], now: [{ action: 'follow', session: 's-9' }], waiting: [] })
      if (args[2] === 'sessions-list') return ok({ sessions: [{ id: 's-9', class: 'code', subtask: 'u-2', module: 'contact', phase: 'red' }] })
      if (args[2] === 'subtasks-list') return ok({ subtasks: [{ id: 'u-2', number: 2, module: 'contact' }], all: [] })
    }
    return fail('unknown')
  })
  await $.command.run({ command: 'panel', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /pruebas de la parte/ }))?.text).toBe('pruebas de la parte 2')
  expect(called).toContain('sessions-list')
  for (const line of draw(await ui.drawn(), 40)) expect(line.length <= 40, `wider than the pane: «${line}»`).toBe(true)
  await ui.unmount()
})

test('activityLines merges events, incidents and runs, newest first, in plain Spanish', () => {
  const now = new Date('2026-12-12T12:00:00')
  const at = (minute: number) => new Date(2026, 11, 12, 10, minute).toISOString()
  const out = {
    events: [
      { delivery: 'CTX-7', kind: 'substate', subject: 'coding', at: at(1) },
      { delivery: 'CTX-7', kind: 'job-launched', subject: 'code', unit: 'u-2', at: at(2) },
      { delivery: 'CTX-7', kind: 'job-ended', subject: 'code', outcome: 'stuck', at: at(5) },
      { delivery: 'CTX-8', kind: 'findings', value: 2, at: at(4) },
    ],
    incidents: [{ id: 'i-1', delivery: 'CTX-7', kind: 'route-stalled', text: '…', by: 'a1', at: at(6) }],
    runs: [{ execution: 'e-1', key: 'web', route: 'release', at: at(3) }],
  }
  expect(activityLines(out, now)).toEqual([
    { at: '10:06', text: 'CTX-7: incidencia route-stalled' },
    { at: '10:05', text: 'CTX-7 termina programar (atascado)' },
    { at: '10:04', text: 'CTX-8: 2 hallazgos' },
    { at: '10:03', text: 'web arranca la versión' },
  ])
  expect(activityLines(out, now, 10).at(-1)).toEqual({ at: '10:01', text: 'CTX-7 pasa a programando' })
  // Nothing readable, nothing said.
  expect(activityLines(undefined, now)).toEqual([])
  expect(activityLines({ events: [{ kind: 'cut' }] }, now)).toEqual([])
})

for (const [name, answer] of [['with activity', 'ok'], ['when activity fails', 'fail']] as const) {
  test(`the pane shows the agents' activity of the factory: ${name}`, async ($, on) => {
    on('command.register', () => ({ value: { command: 'panel' } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    const asked: string[] = []
    on('process.run', (_, e) => {
      const args = e.argv.slice(1, -1)
      if (args[0] === 'whoami') return ok({ ...WHO, roles: ['factory.developer'], harness: 'factory' })
      if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
      if (args[0] === 'task' && args[1] === 'list') return ok({ tasks: [] })
      if (args[0] === 'harness' && args[1] === 'call' && args[2] === 'activity') {
        asked.push(args[3]!)
        if (answer === 'fail') return fail('benkei: FORBIDDEN')
        return ok({
          events: [{ delivery: 'CTX-7', kind: 'person-asked', subject: 'question', at: new Date().toISOString() }],
          incidents: [],
          runs: [{ execution: 'e-1', key: 'CTX-7', route: 'delivery-plan', at: new Date(Date.now() - 60_000).toISOString() }],
        })
      }
      return fail('unknown')
    })
    await $.command.run({ command: 'panel', args: '' } as never)
    expect(asked).toEqual(['{"limit":10}'])
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    if (answer === 'ok') {
      expect((await ui.find({ type: 'Text', text: 'AGENTES' }))).toBeTruthy()
      expect((await ui.find({ type: 'Text', text: /pregunta a una persona$/ }))?.text).toMatch(/^\d\d:\d\d CTX-7 pregunta a una persona$/)
      expect((await ui.find({ type: 'Text', text: /arranca el plan$/ }))).toBeTruthy()
    } else {
      expect(await ui.find({ type: 'Text', text: 'AGENTES' })).toBeUndefined()
    }
    for (const line of draw(await ui.drawn(), 40)) expect(line.length <= 40, `wider than the pane: «${line}»`).toBe(true)
    await ui.unmount()
  })
}

test('paneOf keeps the title and at most eight lines of the pane of the role (decision 155)', () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ label: `l${i}`, value: i }))
  // A line that counts zero is left out (l0); a number is a count, drawn on the right.
  expect(paneOf({ role: 'finance.accountant', pane: { title: 'Proposals and findings', function: 'pane-accountant', lines } })).toEqual({
    title: 'Proposals and findings',
    lines: lines.slice(1, 9).map(l => ({ label: l.label, value: String(l.value), count: true })),
  })
  expect(paneOf({ role: 'factory.pm', pane: { title: 'Waiting on a person', lines: [{ label: 'CTX-9', value: 'Pending count' }, { value: 1 }, { label: 'x', value: { no: 1 } }] } })?.lines).toEqual([
    { label: 'CTX-9', value: 'Pending count', count: false },
    { label: 'x', value: '', count: false },
  ])
  expect(paneOf({ role: 'factory.qa', pane: null })).toBeUndefined()
  expect(paneOf(undefined)).toBeUndefined()
})

test('pendingName says a pending task by its title, by its key without one', () => {
  expect(pendingName({ key: 'FIN-3', data: { title: '  Create the invoice A-0004 of Acme in FacturaScripts\nmore' } })).toBe('Create the invoice A-0004 of Acme in FacturaScripts')
  expect(pendingName({ key: 'IE42|2d8d|2026-12-11|18000:create-in-facturascripts', data: { title: ' ' } })).toBe('IE42|2d8d|2026-12-11|18000:create-in-facturascripts')
  expect(pendingName({ id: 't-1' })).toBe('t-1')
})

test('in a role whose harness declares a pane, the pane shows it under the agent', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [] } }) as never)
  const asked: string[][] = []
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    asked.push(args)
    if (args[0] === 'whoami') return ok({ ...WHO, role: 'finance.accountant', harness: 'finance', task: null })
    if (args[0] === 'role' && args[1] === 'pane')
      return ok({
        role: 'finance.accountant',
        pane: {
          title: 'Proposals and findings',
          function: 'pane-accountant',
          lines: [{ label: 'Tareas para ti', value: 0 }, { label: 'Anthropic · 180,00 €', value: 'espera: aprobar · desde 17/12' }, { label: 'Proposals to answer', value: 3 }, { label: 'Findings', value: 175 }],
        },
      })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    if (args[0] === 'task') return ok({ tasks: [] })
    return fail('unknown')
  })
  await $.command.run({ command: 'panel', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^PROPOSALS AND FINDINGS$/ }))?.text).toBe('PROPOSALS AND FINDINGS')
  expect((await ui.find({ type: 'Text', text: /^Findings$/ }))?.text).toBe('Findings')
  expect((await ui.find({ type: 'Text', text: /^175$/ }))?.text).toBe('175')
  // A line that counts zero is not drawn; a text too long for one line goes under its label.
  expect(await ui.find({ type: 'Text', text: /Tareas para ti/ })).toBeUndefined()
  const drawn = draw(await ui.drawn(), 40)
  show(drawn)
  inMargins(drawn, 40)
  expect(drawn).toContain('  Anthropic · 180,00 €')
  expect(drawn).toContain('    espera: aprobar · desde 17/12')
  await ui.unmount()
  expect(asked.some(a => a[0] === 'role' && a[1] === 'pane')).toBe(true)
})

test('without a role in use the pane of a role is not asked for', async ($, on) => {
  on('command.register', () => ({ value: { command: 'panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [] } }) as never)
  const asked: string[][] = []
  on('process.run', (_, e) => {
    const args = e.argv.slice(1, -1)
    asked.push(args)
    if (args[0] === 'whoami') return ok({ ...WHO, task: null })
    if (args[0] === 'id' && args.length === 2) return fail('benkei: no identity is selected')
    return fail('unknown')
  })
  await $.command.run({ command: 'panel', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.unmount()
  expect(asked.some(a => a[0] === 'role')).toBe(false)
})
