import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Current, Moved, Named, Pending, Pin, Progress, RolePane, TaskState, Usage, View } from '../types'
import { decideBash, decideWrite, freePort, listening, parseDeliver, parseDev, readTargetFile, touched, worktreeOf, worktreePlan } from './local'
import type { TargetFile } from './local'

// The pane beside the chat: who `benkei` is working as, in which company and harness, the task in
// course (`benkei task use`) and the next pending ones. It only runs `benkei` (never reads the
// credentials file: the key lives there) and refreshes after every Bash call that ran `benkei`.
//
// Local work (factory-pipeline §5, piece 7): `/dev <key>` claims a delivery, opens its worktree
// on `task/<task>` and pins it; `/dev <key> live` also starts the target's dev server on a free
// port of 7400-7499; `/dev close` stops it and runs the suite; `/deliver <key>` takes the work
// back to the pipeline. While a delivery is pinned the write guard keeps every write inside its
// worktree (Edit, Write and NotebookEdit; and, as a railing, what a Bash command's words write),
// and the pane shows the delivery, its state and the live port. The pin is an atom of `$.state`:
// it belongs to this session and never reaches another one.

const PANE = 'benkei'
const TITLE = 'Benkei'
const view = atom({ plugin: 'benkei', key: 'view' } as const, { kind: 'none' } as View, { shape: 'view-1' })
const pin = atom({ plugin: 'benkei', key: 'pin' } as const, { kind: 'none' } as Pin, { shape: 'pin-1' })
const usage = atom({ plugin: 'benkei', key: 'usage' } as const, {} as Usage, { shape: 'usage-1' })

/** The context window's fill, from `$.session.usage()` or a `session.measure`. */
async function measure($: EngineInterface, context?: { percent?: number; tokens?: number; window?: number }) {
  const c = context ?? (await $.session.usage().catch(() => undefined))?.context
  if (!c) return
  await update($, usage, (): Usage => ({ percent: c.percent, tokens: c.tokens, window: c.window }))
}

/** How many of `width` cells a percentage fills. */
export function filled(percent: number, width: number): number {
  return Math.max(0, Math.min(width, Math.round((percent / 100) * width)))
}

/** The palette of the pane (truecolor). */
export const PALETTE = {
  background: '#14181d',
  rule: '#262c33',
  text: '#e6edf3',
  value: '#c9d1d9',
  muted: '#6e7681',
  accent: '#d97757',
  ok: '#3fb950',
  warn: '#e3a33a',
  error: '#f85149',
  kind: { color: '#b9a7f5', background: '#2a2140' },
} as const

/** The colour of the context bar: green below 60 %, amber from 60 %, red from 85 %. */
export function fillColor(percent: number): string {
  return percent >= 85 ? PALETTE.error : percent >= 60 ? PALETTE.warn : PALETTE.ok
}

/** How many pending tasks the pane names. */
export const NEXT = 3

/** The pill of each state of the task in course: its words and colours. */
export const PILLS: Record<TaskState, { text: string; color: string; background: string }> = {
  running: { text: '◐ en curso', color: '#79b8ff', background: '#1d2b3a' },
  blocked: { text: '⏸ bloqueada', color: '#e3a33a', background: '#33291a' },
  waiting: { text: '⏸ esperando', color: '#e3a33a', background: '#33291a' },
  error: { text: '✕ error', color: '#f85149', background: '#3a1d1d' },
}

type Subtask = { type?: unknown; engine?: unknown }

/** The substates of a factory delivery, in plain words. */
const PHASES: Record<string, string> = {
  idea: 'idea', prd: 'entrevista', spec: 'especificación', accepted: 'aceptada',
  coding: 'programando', review: 'en revisión', integrated: 'integrada',
  'on-staging': 'en staging', changes: 'con cambios', approved: 'aprobada', done: 'terminada',
}

/** What the next step of a delivery means for the person. */
const NOW: Record<string, string> = {
  follow: 'trabajando…', prd: 'te espera: una pregunta', spec: 'preparando la especificación',
  lane: 'te espera: elegir carril', split: 'repartiendo el trabajo', launch: 'lanzando una parte',
  unblock: 'atascada: hay que mirarla', integrate: 'juntando el trabajo', review: 'en revisión',
  cut: 'preparando la versión', close: 'te espera: cerrarla',
}

/** The questions of the pipeline a person answers from their session (decision 128). */
const QUESTIONS = new Set(['factory-answer-question', 'factory-decide-finding'])

/**
 * What the factory says of the job a `follow` step follows: the code and integration jobs of the
 * delivery (`sessions-list`, its `sessions`) and its units (`subtasks-list`, its `subtasks`, for
 * their `number`). The PRD, spec and review jobs are not listed there.
 */
export type Running = { sessions?: unknown; units?: unknown }

const list = (value: unknown): any[] => (Array.isArray(value) ? value : [])

/**
 * What a `follow` step is running, in plain words. A job of `sessions-list` is a code job (its
 * executor phase: `red` writes the tests, `judging` checks them) or the integration (`delivery`).
 * Any other is a PRD, spec or review job, told by the substate of the delivery.
 */
export function runningNow(session: unknown, substate: string, units: { done: number; total: number }, running: Running = {}): string {
  // Without the session, or without the jobs to look it up in, say no more than that it works.
  if (typeof session !== 'string' || !Array.isArray(running.sessions)) return NOW.follow!
  const job = list(running.sessions).find(s => s?.id === session)
  if (job) {
    if (job.class === 'delivery') return 'juntando el trabajo'
    const unit = list(running.units).find(u => u?.id === job.subtask)
    const part = typeof unit?.number === 'number' ? `la parte ${unit.number}` : typeof job.module === 'string' ? job.module : 'una parte'
    const phase = String(job.phase ?? '')
    if (phase === 'red') return `pruebas de ${part}`
    if (phase === 'judging') return `revisando ${part}`
    if (phase === 'preparing') return `preparando ${part}`
    return `programando ${part}`
  }
  if (substate === 'idea' || substate === 'prd') return 'entrevista (PRD)'
  if (substate === 'spec') return 'especificando'
  if (substate === 'changes') return 'preparando los cambios'
  if (substate === 'review' || (units.total > 0 && units.done === units.total)) return 'revisando'
  if (substate === 'accepted' || substate === 'coding') return 'especificando una parte'
  return NOW.follow!
}

/**
 * The progress of a delivery from `deliveries-next-step` (its first delivery, `now` and `waiting`);
 * for a `follow` step, what runs (`running`, read apart).
 */
export function progressOf(out: any, running?: Running): Progress | undefined {
  const d = Array.isArray(out?.deliveries) ? out.deliveries[0] : undefined
  if (!d || typeof d !== 'object') return undefined
  const sub = String(d.substate ?? d.stage ?? '')
  const step = Array.isArray(out.now) && out.now[0] ? out.now[0] : undefined
  const action = step ? String(step.action ?? '') : ''
  const waits = [...(Array.isArray(d.waiting) ? d.waiting : []), ...(Array.isArray(out.waiting) ? out.waiting : [])]
  const total = Number(d.units?.total ?? 0)
  const done = Number(d.units?.done ?? 0)
  const yours = waits.length > 0 || (NOW[action] ?? '').startsWith('te espera') || d.blocked === true
  const said = action === 'follow' ? runningNow(step?.session, sub, { done, total }, running) : NOW[action]
  const asks = waits.length > 0 && waits.every(w => QUESTIONS.has(String(w?.type ?? '')))
  const now = asks ? 'te espera: una pregunta' : waits.length > 0 ? 'te espera: una decisión tuya' : said ?? (d.blocked ? 'bloqueada' : undefined)
  return { phase: PHASES[sub] ?? sub, now, units: total > 0 ? `${done} de ${total}` : undefined, yours }
}

/**
 * The state of a task in course, from its status (contracts/tasks: scheduled, open, claimed,
 * awaiting_effect) and its open subtasks: waiting for its effect, for its date or for a person
 * (an open `question` or `action` of the engine) is amber `esperando`; an open `unblock` is
 * amber `bloqueada`; open or claimed otherwise is blue `en curso`. The contract has no failed
 * status: red is a task that could not be read.
 */
export function taskState(status: string, open: readonly Subtask[] = []): TaskState {
  if (status === 'awaiting_effect' || status === 'scheduled') return 'waiting'
  const engine = (type: string) => open.some(t => t.engine === true && t.type === type)
  if (engine('unblock')) return 'blocked'
  if (engine('question') || engine('action')) return 'waiting'
  return 'running'
}

/** When a task started, as the pane says it: `10:21` (or `10/12` another day) and `hace 7 min`. */
export function started(created: string | undefined, now: Date): { at: string; ago: string } | undefined {
  const then = created ? new Date(created) : undefined
  if (!then || Number.isNaN(then.getTime())) return undefined
  const two = (n: number) => String(n).padStart(2, '0')
  const sameDay = then.toDateString() === now.toDateString()
  const at = sameDay ? `${two(then.getHours())}:${two(then.getMinutes())}` : `${two(then.getDate())}/${two(then.getMonth() + 1)}`
  const minutes = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 60_000))
  const ago = minutes < 60 ? `hace ${minutes} min` : minutes < 24 * 60 ? `hace ${Math.floor(minutes / 60)} h` : `hace ${Math.floor(minutes / (24 * 60))} d`
  return { at, ago }
}

/** "Empresa › Departamento", or the company alone. */
export function place(company: string, department?: string): string {
  return department ? `${company} › ${department}` : company
}

/** How many lines of the agents' activity the pane shows. */
export const MOVED = 4

/** The jobs of the factory, in plain words. */
const JOBS: Record<string, string> = {
  code: 'programar', prd: 'la entrevista', spec: 'la especificación', review: 'la revisión',
  delivery: 'juntar el trabajo', usertest: 'la prueba de usuario', cut: 'el corte', deploy: 'el despliegue',
}

/** How a job ended, in plain words. */
const OUTCOMES: Record<string, string> = { done: 'bien', ok: 'bien', stuck: 'atascado', error: 'con error', cancelled: 'cancelado' }

/** The routes of the factory, in plain words. */
const ROUTES: Record<string, string> = {
  'delivery-plan': 'el plan', 'delivery-build-fast': 'la construcción', 'delivery-build-critical': 'la construcción',
  release: 'la versión',
}

/** The margin of the pane, in columns, left and right of every line. */
const PAD_LEFT = 2
const PAD_RIGHT = 2

/** How many lines of the pane of a role are shown (boundary 4.1.0). */
const PANE_LINES = 8

/**
 * The pane of the role in use, from `benkei role pane --json` (its `output`): its title and its
 * lines, the values as text. Undefined when there is no role in use or its harness declares no pane.
 */
export function paneOf(out: any): RolePane | undefined {
  const pane = out?.pane
  if (!pane || typeof pane.title !== 'string') return undefined
  const lines = list(pane.lines)
    .filter(l => typeof l?.label === 'string')
    .filter(l => l.value !== 0)
    .slice(0, PANE_LINES)
    .map(l => ({ label: String(l.label), value: typeof l.value === 'string' || typeof l.value === 'number' ? String(l.value) : '', count: typeof l.value === 'number' }))
  return { title: pane.title, lines }
}

/** A pending task as the pane names it: its title (`data.title`), else its key. */
export function pendingName(t: any): string {
  const title = typeof t?.data?.title === 'string' ? t.data.title.trim().split('\n')[0]!.trim() : ''
  return title || String(t?.key ?? t?.id ?? '?')
}

/** One event of `activity` (its `events`), in a short Spanish line; undefined when it says nothing. */
function eventText(e: any): string | undefined {
  const key = typeof e?.delivery === 'string' ? e.delivery : '?'
  const subject = typeof e?.subject === 'string' ? e.subject : ''
  const job = JOBS[subject] ?? (subject || 'un trabajo')
  switch (e?.kind) {
    case 'substate': return `${key} pasa a ${PHASES[subject] ?? (subject || '?')}`
    case 'job-launched': return `${key} empieza ${job}`
    case 'job-ended': {
      const how = typeof e.outcome === 'string' ? OUTCOMES[e.outcome] ?? e.outcome : undefined
      return `${key} termina ${job}${how ? ` (${how})` : ''}`
    }
    case 'findings': return typeof e.value === 'number' ? `${key}: ${e.value} ${e.value === 1 ? 'hallazgo' : 'hallazgos'}` : `${key}: hallazgos`
    case 'person-asked': return `${key} pregunta a una persona`
    case 'person-answered': return `${key}: una persona respondió`
    case 'cut': return `${key}: versión cortada`
    default: return typeof e?.kind === 'string' ? `${key}: ${e.kind}` : undefined
  }
}

/**
 * What the factory's agents did last, from `activity` (`events`, `incidents` and route `runs`):
 * merged, newest first, the first `limit` in short Spanish lines.
 */
export function activityLines(out: any, now: Date, limit = MOVED): Moved[] {
  const all: { at: string; text: string | undefined }[] = [
    ...list(out?.events).map(e => ({ at: e?.at, text: eventText(e) })),
    ...list(out?.incidents).map(i => ({ at: i?.at, text: `${typeof i?.delivery === 'string' ? `${i.delivery}: ` : ''}incidencia ${String(i?.kind ?? '')}`.trim() })),
    ...list(out?.runs).map(r => ({ at: r?.at, text: `${String(r?.key ?? '?')} arranca ${ROUTES[String(r?.route ?? '')] ?? `la ruta ${String(r?.route ?? '?')}`}` })),
  ]
  return all
    .filter((m): m is { at: string; text: string } => typeof m.at === 'string' && typeof m.text === 'string' && !Number.isNaN(new Date(m.at).getTime()))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, limit)
    .map(m => ({ at: started(m.at, now)?.at ?? '', text: m.text }))
}

const RUNS_BENKEI =/(^|[\s;&|(`$])benkei(\s|$)/
/** An engine task id, as the executor takes it (contract executor I4): it names the branch `task/<task>`. */
const TASK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const names = new Map<string, string>()

/** The last view drawn: what the model is told of Benkei at the top of each request. */
let lastView: View = { kind: "none" }

/**
 * The section of the system prompt this plugin adds: in a session started by `benkei claude`,
 * "who am I" and "which company" are questions about the key, answered by `benkei whoami`, not
 * by the CLAUDE.md files or the account of Claude Code (seen 2026-12-11: Claude answered from the
 * workspace instead).
 */
export function whoSection(v: View): string {
  const lines = [
    "This session works with Benkei through the `benkei` command line (skill benkei). Questions about who the person or the agent is, which company, department, roles or harness they work in, are about the Benkei key: answer them with `benkei whoami --json`, never from CLAUDE.md files, the workspace or the account of Claude Code.",
    "Answer in the language the person writes in (Spanish when they write Spanish), even though the skills, the command line and its output are in English.",
    "When the person says to work on a task, or you start working on one, first run `benkei task use <key or id>` so the pane shows it as the task in course; when it is closed or the person moves to something else, run `benkei task use --none` (or `task use` the next one).",
  ]
  if (v.kind === "up") {
    const name = (n: { id: string; name?: string }) => n.name ?? n.id
    lines.push(
      `Last \`benkei whoami\` (${v.at}): agent ${name(v.actor)} (${v.actor.kind}) of the company ${name(v.company)}${v.department ? `, department ${name(v.department)}` : ""}; roles ${v.roles.join(", ") || "none"}${v.role ? ` (the role in use is ${v.role}: every call is narrowed to it)` : ""}; the key ${v.readOnly ? "only reads" : "reads and writes"}; harness in use ${v.harness ?? "none"}; task in course ${v.task ? `${v.task.key} (${v.task.state})` : "none"}; selected identity ${v.identity ? name(v.identity) : "none"}. The key belongs to that agent; it acts for, and answers to, ${v.supervisors?.length ? `its supervisor${v.supervisors.length > 1 ? "s" : ""} ${v.supervisors.map(name).join(", ")} (the person at the terminal is one of them)` : "a person who supervises it"}. Say both: the agent, and the person it works for.`,
    )
  } else if (v.kind === "down") {
    lines.push(`\`benkei whoami\` failed last time (${v.reason}): say so, and do not guess the company.`)
  }
  return lines.join("\n")
}

/** How often the pane reads again while a task is in course. */
const FOLLOW_MS = 20 * 1000

/** The claim is refreshed this often while a delivery is pinned (§5: stale after 4 hours). */
const HEARTBEAT_MS = 30 * 60 * 1000
/** A test command or the suite may take this long (the most `$.process.run` allows). */
const TESTS_MS = 10 * 60 * 1000

/** The dev server of live mode, while it runs: stopping it ends the child. */
let server: { stop: () => void } | undefined

const clock = () => {
  const d = new Date()
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

const firstLine = (text: string) => text.trim().split('\n')[0]?.replace(/^benkei:\s*/, '') ?? ''

const bin = 'benkei'

async function run($: EngineInterface, args: string[]) {
  const ran = await $.process.run([bin, ...args, '--json'], { timeoutMs: 10_000 })
  if (ran.exitCode !== 0) return { ok: false as const, reason: firstLine(ran.stderr) || `exit ${ran.exitCode}` }
  try {
    return { ok: true as const, value: JSON.parse(ran.stdout)?.output }
  } catch {
    return { ok: false as const, reason: 'benkei answered something that is not JSON' }
  }
}

/** A function of the harness `factory`, with the key of the person (`benkei harness call`). */
const factory = ($: EngineInterface, fn: string, args: unknown) =>
  run($, ['harness', 'call', fn, JSON.stringify(args), '--harness', 'factory'])

/**
 * For a `follow` step, the jobs of the delivery and, for a code job, its units: read only then.
 * What cannot be read is left out, and the pane says less.
 */
async function runningOf($: EngineInterface, delivery: string, out: any): Promise<Running | undefined> {
  const step = Array.isArray(out?.now) ? out.now[0] : undefined
  if (step?.action !== 'follow' || typeof step.session !== 'string') return undefined
  const jobs = await factory($, 'sessions-list', { delivery })
  if (!jobs.ok) return undefined
  const sessions = list(jobs.value?.sessions)
  const job = sessions.find(s => s?.id === step.session)
  if (job?.class !== 'code') return { sessions }
  const units = await factory($, 'subtasks-list', { delivery })
  return { sessions, units: units.ok ? units.value?.subtasks : undefined }
}

async function git($: EngineInterface, args: string[], cwd?: string, timeoutMs = 60_000) {
  const ran = await $.process.run(['git', ...args], { cwd, timeoutMs })
  return { ok: ran.exitCode === 0, out: ran.stdout.trim(), err: firstLine(ran.stderr) || `git exit ${ran.exitCode}` }
}

/** A command of the target file, run as the executor runs it: `sh -c` in the root of a tree. */
async function sh($: EngineInterface, command: string, cwd: string) {
  const ran = await $.process.run(['sh', '-c', command], { cwd, timeoutMs: TESTS_MS })
  const tail = (ran.stdout + ran.stderr).trim().split('\n').slice(-5).join('\n')
  return { ok: ran.exitCode === 0, tail }
}

async function named($: EngineInterface, id: string | undefined): Promise<Named | undefined> {
  if (!id) return undefined
  if (!names.has(id)) {
    const got = await run($, ['id', 'show', id])
    const name = got.ok ? got.value?.identity?.name : undefined
    if (typeof name === 'string') names.set(id, name)
  }
  return { id, name: names.get(id) }
}

/** The state of the pinned delivery, as the board says it (`Building · coding`). */
async function refreshPin($: EngineInterface) {
  const p = await read($, pin)
  if (p.kind !== 'pinned') return
  const got = await factory($, 'deliveries-state', { delivery: p.key })
  if (!got.ok) return
  const words = `${got.value?.state ?? '?'} · ${got.value?.substate ?? '?'}${got.value?.blocked ? ' · blocked' : ''}`
  await update($, pin, (now): Pin => (now.kind === 'pinned' && now.key === p.key ? { ...now, state: words } : now))
}

async function refresh($: EngineInterface) {
  let who
  try {
    who = await run($, ['whoami'])
  } catch (error) {
    const reason = String(error).includes('ENOENT') ? `no ${bin} on the PATH of Claude Code` : String(error)
    lastView = { kind: 'down', reason, at: clock() }
    await update($, view, (): View => lastView)
    return
  }
  if (!who.ok) {
    const reason = who.reason
    lastView = { kind: 'down', reason, at: clock() }
    await update($, view, (): View => lastView)
    return
  }
  const w = who.value ?? {}
  // `whoami --json` already carries the names (cli 2026-12-10): seed the cache, no lookups.
  const given = w.names ?? {}
  for (const [id, name] of [[w.actor?.id, given.agent], [w.company, given.company], [w.department, given.department]]) {
    if (typeof id === 'string' && typeof name === 'string') names.set(id, name)
  }
  const sel = await run($, ['id', 'show'])
  const identity: Named | undefined = sel.ok && sel.value?.identity?.id ? { id: sel.value.identity.id, name: sel.value.identity.name } : undefined
  if (identity?.name) names.set(identity.id, identity.name)
  const actor = await named($, w.actor?.id)
  // `harness` since boundary 4.0.0; a `benkei` of the release before still says `app` (decision 154 C).
  const harness = typeof w.harness === 'string' ? w.harness : typeof w.app === 'string' ? w.app : undefined
  const task = await current($, w.task, harness)
  // The pending tasks of the harness in use: `task list` narrows itself to it (tasks I54). One page is
  // enough to say "50+": the pane names the first ones and counts the rest.
  const tasks = harness ? await run($, ['task', 'list']) : undefined
  let pending: Pending | undefined
  if (tasks?.ok && Array.isArray(tasks.value?.tasks)) {
    const others = (tasks.value.tasks as any[]).filter(t => t && t.id !== task?.id)
    pending = { names: others.slice(0, NEXT).map(pendingName), total: `${others.length}${tasks.value.next ? '+' : ''}` }
  }
  const roles: string[] = Array.isArray(w.roles) ? w.roles.filter((r: unknown): r is string => typeof r === 'string') : []
  // What the factory's agents did last: only for a key with a role of the factory; nothing when it fails.
  let activity: Moved[] | undefined
  if (roles.some(r => r.startsWith('factory.'))) {
    const moved = await factory($, 'activity', { limit: 10 }).catch(() => undefined)
    if (moved?.ok) activity = activityLines(moved.value, new Date())
  }
  // What the role in use works on, as its harness declares it (decision 155); nothing when it fails.
  const role = typeof w.role === 'string' ? w.role : undefined
  let pane: RolePane | undefined
  if (role) {
    const read = await run($, ['role', 'pane']).catch(() => undefined)
    if (read?.ok) pane = paneOf(read.value)
  }
  const next: View = {
    kind: 'up',
    at: clock(),
    actor: { id: actor?.id ?? '?', name: actor?.name, kind: w.actor?.kind ?? '?' },
    company: (await named($, w.company)) ?? { id: '?' },
    department: await named($, w.department),
    roles,
    role,
    readOnly: w.readOnly === true,
    harness,
    pending,
    task,
    activity,
    pane,
    identity,
    supervisors: Array.isArray(w.supervisors) ? w.supervisors.filter((p: any) => typeof p?.id === 'string').map((p: any): Named => ({ id: p.id, name: typeof p.name === 'string' ? p.name : undefined })) : [],
  }
  lastView = next
  await update($, view, () => next)
  await refreshPin($)
  await measure($).catch(() => undefined)
}

/**
 * The task in course from `whoami --json` (its `task`): `null` or absent is none (none set, or
 * closed or gone); `{ id, error }` could not be read. Open subtasks are looked at only when it has
 * some, to say whether it is blocked or waits for a person.
 */
async function current($: EngineInterface, t: any, harness: string | undefined): Promise<Current | undefined> {
  if (!t || typeof t !== 'object' || typeof t.id !== 'string') return undefined
  if (typeof t.error === 'string') return { id: t.id, key: t.id, title: `no se pudo leer: ${t.error}`, state: 'error' }
  let open: Subtask[] = []
  if (typeof t.subtasks?.open === 'number' && t.subtasks.open > 0) {
    const listed = await run($, ['task', 'list', '--parent', t.id])
    if (listed.ok && Array.isArray(listed.value?.tasks)) open = listed.value.tasks
  }
  const type = typeof t.type === 'string' ? t.type : undefined
  const owner = typeof t.harness === 'string' ? t.harness : typeof t.app === 'string' ? t.app : harness
  const title = typeof t.data?.title === 'string' && t.data.title.trim() ? t.data.title.trim() : undefined
  // A factory delivery says where it is: read from the factory, the same key.
  let progress: Progress | undefined
  if (type === 'factory-delivery' && typeof t.key === 'string') {
    const step = await factory($, 'deliveries-next-step', { delivery: t.key })
    if (step.ok) progress = progressOf(step.value, await runningOf($, t.key, step.value))
  }
  return {
    id: t.id,
    key: typeof t.key === 'string' ? t.key : t.id,
    title,
    process: type && owner && !type.includes('.') ? `${owner}.${type}` : type,
    state: progress?.yours ? 'waiting' : taskState(String(t.status ?? ''), open),
    created: typeof t.created === 'string' ? t.created : undefined,
    progress,
  }
}

// ── Local work ────────────────────────────────────────────────────────────

/** The target file as it is on the default branch: what the executor reads too (its I5). */
async function targetFile($: EngineInterface, p: Extract<Pin, { kind: 'pinned' }>): Promise<TargetFile | undefined> {
  const shown = await git($, ['show', `origin/${p.defaultBranch}:benkei.target.json`], p.worktree)
  return shown.ok ? readTargetFile(shown.out) : undefined
}

function stopServer() {
  server?.stop()
  server = undefined
}

/** Starts `dev.command` in the worktree with `PORT` set, on a free port of 7400-7499. */
async function startServer($: EngineInterface, p: Extract<Pin, { kind: 'pinned' }>): Promise<{ port: number; url: string } | { bad: string }> {
  const file = await targetFile($, p)
  if (!file) return { bad: `no valid benkei.target.json on origin/${p.defaultBranch}` }
  if (!file.dev) return { bad: 'the target file has no `dev` (command and port): live mode cannot start a server' }
  const ss = await $.process.run(['ss', '-Hltn'], { timeoutMs: 5_000 }).catch(() => undefined)
  const port = freePort(listening(ss?.stdout ?? ''))
  if (port === undefined) return { bad: 'no free port in 7400-7499' }
  stopServer()
  const child = $.process.spawn({ argv: ['sh', '-c', file.dev.command], cwd: p.worktree, env: { PORT: String(port) } })
  server = { stop: () => void child.return(undefined as never).catch(() => undefined) }
  const key = p.key
  void (async () => {
    try {
      for await (const _piece of child) {
        // The output is the dev server's: it stays out of the transcript.
      }
    } catch {
      // It could not start, or it was stopped.
    }
    await update($, pin, (now): Pin => (now.kind === 'pinned' && now.key === key ? { ...now, port: undefined, url: undefined } : now))
  })().catch(() => undefined)
  return { port, url: `http://localhost:${port}` }
}

async function heartbeat($: EngineInterface) {
  const p = await read($, pin)
  if (p.kind !== 'pinned') return
  await factory($, 'deliveries-claim', { delivery: p.key, mode: p.mode, ...(p.port ? { port: p.port } : {}) })
}

async function devOpen($: EngineInterface, key: string, live: boolean): Promise<string> {
  const current = await read($, pin)
  if (current.kind === 'pinned' && current.key !== key) return `${current.key} is pinned in this session. End it first with /dev close.`
  const mode = live ? 'live' : 'worker'
  const claimed = await factory($, 'deliveries-claim', { delivery: key, mode })
  if (!claimed.ok) return `Could not claim ${key}: ${claimed.reason}`
  const task: unknown = claimed.value?.delivery?.task
  if (typeof task !== 'string' || !TASK.test(task)) {
    await factory($, 'deliveries-unclaim', { delivery: key })
    return `The factory answered the claim of ${key} without a valid task, so there is no branch to work on. The claim was given back; tell the person.`
  }
  const target = claimed.value?.target ?? {}
  const integration: string = target.integrationBranch ?? 'release/next'
  const defaultBranch: string = target.defaultBranch ?? 'main'
  const branch = `task/${task}`
  const top = await git($, ['rev-parse', '--show-toplevel'])
  if (!top.ok) {
    await factory($, 'deliveries-unclaim', { delivery: key })
    return `Not in a git repository: open Claude Code in the folder of ${target.repository ?? 'the target'}. The claim was given back.`
  }
  const worktree = worktreeOf(top.out, key)
  const exists = await git($, ['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'])
  if (!exists.ok) {
    await git($, ['fetch', 'origin'], top.out, 120_000)
    const has = async (ref: string) => (await git($, ['rev-parse', '--verify', '--quiet', ref], top.out)).ok
    const plan = worktreePlan({
      worktree,
      branch,
      hasLocal: await has(`refs/heads/${branch}`),
      hasRemote: await has(`refs/remotes/origin/${branch}`),
      hasIntegration: await has(`refs/remotes/origin/${integration}`),
      integration,
      defaultBranch,
    })
    const made = await git($, plan.argv.slice(1), top.out)
    if (!made.ok) {
      await factory($, 'deliveries-unclaim', { delivery: key })
      return `Could not make the worktree of ${key} (${made.err}). The claim was given back.`
    }
  } else if (exists.out !== branch) {
    return `${worktree} exists on ${exists.out}, not on ${branch}. Move it away and run /dev ${key} again.`
  }
  const pinned: Pin = { kind: 'pinned', key, task, worktree, branch, mode, executor: target.servedBy === 'executor', integration, defaultBranch }
  await update($, pin, () => pinned)
  const lines = [
    `Delivery ${key} is claimed (${mode}) and pinned. Its worktree is ${worktree}, on the branch ${branch}.`,
    `Write only inside that worktree: the plugin refuses writes elsewhere until /dev close or /deliver ${key}.`,
    `Read its PRD and SPEC with \`benkei harness call deliveries-get '{"delivery":"${key}"}' --json\`; the paths and the tests of each module are in benkei.target.json.`,
    `Commit there. When the tests are green, /deliver ${key} takes it back to the pipeline.`,
  ]
  if (live) {
    const started = await startServer($, pinned)
    if ('bad' in started) {
      lines.push(`The dev server did not start: ${started.bad}.`)
    } else {
      await factory($, 'deliveries-claim', { delivery: key, mode, port: started.port })
      await update($, pin, (now): Pin => (now.kind === 'pinned' ? { ...now, port: started.port, url: started.url } : now))
      lines.push(`The dev server runs on ${started.url}: open it in Chrome; it reloads as files change.`)
    }
  }
  void refreshPin($).catch(() => undefined)
  return lines.join('\n')
}

async function devClose($: EngineInterface, unclaim: boolean): Promise<string> {
  const p = await read($, pin)
  if (p.kind !== 'pinned') return 'No delivery is pinned in this session.'
  stopServer()
  const lines: string[] = []
  const file = await targetFile($, p)
  if (file) {
    const suite = await sh($, file.suite, p.worktree)
    lines.push(suite.ok ? 'The suite is green.' : `The suite failed:\n${suite.tail}`)
  } else {
    lines.push(`No valid benkei.target.json on origin/${p.defaultBranch}: the tests were not run.`)
  }
  if (unclaim) {
    const given = await factory($, 'deliveries-unclaim', { delivery: p.key })
    lines.push(given.ok ? `The claim of ${p.key} was given back.` : `The claim could not be given back: ${given.reason}`)
  } else {
    lines.push(`The claim of ${p.key} stays; /dev ${p.key} opens it again, /deliver ${p.key} takes it back to the pipeline.`)
  }
  await update($, pin, (): Pin => ({ kind: 'none' }))
  return [`${p.key} is no longer pinned; the worktree ${p.worktree} stays.`, ...lines].join('\n')
}

async function deliver($: EngineInterface, key: string): Promise<string> {
  const p = await read($, pin)
  if (p.kind !== 'pinned' || p.key !== key) return `${key} is not pinned in this session: open it with /dev ${key} first.`
  const dirty = await git($, ['status', '--porcelain'], p.worktree)
  if (!dirty.ok || dirty.out !== '') return `The worktree of ${key} has changes that are not committed: commit them (or drop them) first.`
  const fetched = await git($, ['fetch', 'origin'], p.worktree, 120_000)
  if (!fetched.ok) return `Could not fetch origin: ${fetched.err}`
  const file = await targetFile($, p)
  if (!file) return `No valid benkei.target.json on origin/${p.defaultBranch}: nothing can be checked.`
  const hasIntegration = (await git($, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${p.integration}`], p.worktree)).ok
  const base = hasIntegration ? `origin/${p.integration}` : `origin/${p.defaultBranch}`
  const changed = await git($, ['diff', '--name-only', `${base}...HEAD`], p.worktree)
  if (!changed.ok) return `Could not compare ${p.branch} with ${base} (${changed.err}); nothing was pushed.`
  const files = changed.out.split('\n').filter(Boolean)
  if (files.length === 0) return `${p.branch} has nothing that ${base} does not have: nothing to deliver.`
  for (const m of touched(files, file.modules)) {
    const t = await sh($, m.test, p.worktree)
    if (!t.ok) return `The tests of the module ${m.name} fail; nothing was pushed:\n${t.tail}`
  }
  const suite = await sh($, file.suite, p.worktree)
  if (!suite.ok) return `The suite fails; nothing was pushed:\n${suite.tail}`
  // Fast-forward only: a push that is not is refused by git, and never forced.
  const pushed = await git($, ['push', 'origin', `${p.branch}:refs/heads/${p.branch}`], p.worktree, 120_000)
  if (!pushed.ok) return `Could not push ${p.branch}: ${pushed.err}`
  let commit = (await git($, ['rev-parse', 'HEAD'], p.worktree)).out
  if (!p.executor) {
    // A `local` target: merged --no-ff into the integration branch here, in a worktree of its own.
    const root = p.worktree.replace(/\/worktrees\/[^/]+$/, '')
    const temp = worktreeOf(root, `.deliver-${key}`)
    const made = await git($, ['worktree', 'add', '--detach', temp, base], root)
    if (!made.ok) return `Pushed ${p.branch}, but could not make a worktree to merge it: ${made.err}`
    const done = async (text: string) => {
      await git($, ['worktree', 'remove', '--force', temp], root)
      return text
    }
    const merged = await git($, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${p.branch} (${key})`, p.branch], temp)
    if (!merged.ok) return done(`Pushed ${p.branch}, but it does not merge into ${p.integration} (${merged.err}): bring ${p.integration} into the branch and deliver again.`)
    const merge = await sh($, file.suite, temp)
    if (!merge.ok) return done(`Pushed ${p.branch}, but the suite fails once merged into ${p.integration}:\n${merge.tail}`)
    const up = await git($, ['push', 'origin', `HEAD:refs/heads/${p.integration}`], temp, 120_000)
    if (!up.ok) return done(`Pushed ${p.branch}, but could not push ${p.integration}: ${up.err}`)
    commit = (await git($, ['rev-parse', 'HEAD'], temp)).out
    await done('')
  }
  const said = await factory($, 'deliveries-integrated', { delivery: key, commit })
  if (!said.ok) return `The code is pushed (${commit.slice(0, 12)}), but the factory refused it: ${said.reason}. Tell the person.`
  stopServer()
  await update($, pin, (): Pin => ({ kind: 'none' }))
  const state = said.value?.state
  const where = p.executor
    ? `The executor integrates ${p.branch} into ${p.integration} (job ${said.value?.session?.job ?? '?'}): follow it with sessions-refresh.`
    : `Merged into ${p.integration} at ${commit.slice(0, 12)}.`
  return [`${key} is delivered: ${state?.state ?? '?'} · ${state?.substate ?? '?'}.`, where, `The worktree ${p.worktree} stays; it is no longer pinned.`].join('\n')
}

export const register: Register = on => {

  on('session.start', async ($, e, next) => {
    // The pane first: a command the engine refuses must not keep it closed.
    void $.ui.open({ id: PANE, title: TITLE })
    // Not `benkei`: that name is the plugin's skill (/benkei:benkei); the command is /benkei:panel.
    const commands = [
      { name: 'panel', description: 'Open the Benkei pane and refresh it' },
      { name: 'dev', description: 'Work a delivery here: claim it, open its worktree and pin it', argumentHint: '<key> [live] | close [--unclaim]' },
      { name: 'deliver', description: 'Take the pinned delivery back to the pipeline: tests, push, integrate', argumentHint: '<key>' },
    ]
    for (const command of commands) {
      try {
        await $.command.register(command)
      } catch {
        // A refused name leaves the rest working.
      }
    }
    void refresh($)
    $.clock.every(HEARTBEAT_MS, () => void heartbeat($).catch(() => undefined))
    // While a task is in course the pane follows it by itself: no need to run `benkei` to see it move.
    $.clock.every(FOLLOW_MS, () => { if (lastView.kind === 'up' && lastView.task) void refresh($).catch(() => undefined) })
    return next(e)
  })

  // The pane shows how full the context is; it only watches.
  on('session.measure', async ($, e, next) => {
    void measure($, e.context).catch(() => undefined)
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    return { sections: [...composed.sections, { id: 'benkei:who', text: whoSection(lastView), scope: 'session' as const }] }
  })

  on('command.run', { command: 'panel' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    await refresh($)
    const v = await read($, view)
    return { text: v.kind === 'down' ? `Benkei pane: not connected (${v.reason}).` : 'Benkei pane refreshed.' }
  })

  on('command.run', { command: 'dev' }, async ($, e) => {
    const asked = parseDev(e.args)
    switch (asked.kind) {
      case 'bad':
        return { text: asked.reason }
      case 'show': {
        const p = await read($, pin)
        return { text: p.kind === 'pinned' ? `${p.key} is pinned (${p.mode}) in ${p.worktree}${p.url ? `, live on ${p.url}` : ''}.` : 'No delivery is pinned. /dev <key> works one here.' }
      }
      case 'close':
        return { text: await devClose($, asked.unclaim) }
      case 'open':
        return { text: await devOpen($, asked.key, asked.live) }
    }
  })

  on('command.run', { command: 'deliver' }, async ($, e) => {
    const asked = parseDeliver(e.args)
    if ('bad' in asked) return { text: asked.bad }
    return { text: await deliver($, asked.key) }
  })

  // The write guard: with a delivery pinned, a write goes only inside its worktree. It fails
  // closed: a guard that throws or runs out of time would otherwise let the write through.
  // Claude Code's own state stays writable, but not its settings nor its hooks (`guardsItself`).
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const p = await read($, pin)
    if (p.kind !== 'pinned') return next(e)
    const home = (await $.env.get('HOME')) ?? ''
    const input = e as { file_path?: string; notebook_path?: string }
    const verdict = decideWrite({
      path: input.file_path ?? input.notebook_path ?? '',
      cwd: await $.session.cwd(),
      worktree: p.worktree,
      key: p.key,
      alsoAllowed: home ? [`${home}/.claude`, '/tmp'] : ['/tmp'],
      home: home || undefined,
    })
    return verdict.allow ? next(e) : { deny: verdict.reason }
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'The write guard of the plugin benkei failed, so nothing was written. Try again; if it repeats, say the plugin is broken.' }))

  // The railing on Bash (`decideBash`): with a delivery pinned, a command whose words write
  // outside the worktree is refused. Best effort, not a jail; it fails closed as the write guard.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const p = await read($, pin)
    if (p.kind !== 'pinned') return next(e)
    const home = (await $.env.get('HOME')) ?? ''
    const verdict = decideBash({
      command: e.command,
      cwd: await $.session.cwd(),
      worktree: p.worktree,
      key: p.key,
      alsoAllowed: home ? [`${home}/.claude`, '/tmp'] : ['/tmp'],
      home: home || undefined,
    })
    return verdict.allow ? next(e) : { deny: verdict.reason }
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'The write guard of the plugin benkei failed on this command, so it did not run. Try again; if it repeats, say the plugin is broken.' }))

  // It only watches: whatever fails here, the call goes on as if the hook were not there.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (RUNS_BENKEI.test(e.command)) void refresh($).catch(() => undefined)
    return ran
  }).catch((_$, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const v = await read($, view)
    const p = await read($, pin)
    const u = await read($, usage)
    const C = PALETTE
    // Every line is sized to the body less a margin on each side, so nothing touches or runs past the
    // edges of the pane.
    const body = Math.max(10, Math.floor(e.props.bodyColumns ?? 40))
    const width = Math.max(6, body - PAD_LEFT - PAD_RIGHT)
    const LABEL = 11
    const rule = <Text color={C.rule} wrap="clip">{'─'.repeat(width)}</Text>
    const title = (text: string, color: string = C.muted) => <Text color={color} wrap="truncate-end">{text}</Text>
    /** A labelled row: the label dimmed and the value, cut at the edge rather than spilling. */
    const row = (label: string, value: RenderChildren, color: string = C.value) => (
      <Box flexDirection="row">
        <Box width={LABEL} flexShrink={0}><Text color={C.muted}>{label}</Text></Box>
        <Box flexShrink={1}><Text color={color} wrap="truncate-end">{value}</Text></Box>
      </Box>
    )
    /** A section under a thin rule; `gap` leaves a blank line between its title and the body. */
    const section = (children: RenderChildren) => (
      <Box flexDirection="column">
        {rule}
        <Box flexDirection="column" paddingY={1}>{children}</Box>
      </Box>
    )
    const said = (n: Named | undefined, none: string) => (n ? n.name ?? n.id.slice(0, 8) : none)

    const status =
      v.kind === 'up'
        ? <Text color={C.ok}>● conectado</Text>
        : v.kind === 'down'
          ? <Text color={C.error}>✗ sin conexión</Text>
          : <Text color={C.warn}>○ consultando</Text>
    const where = v.kind === 'up' ? place(said(v.company, '?'), v.department ? said(v.department, '-') : undefined) : v.kind === 'down' ? 'sin datos' : '…'
    const header = (
      <Box flexDirection="column" paddingBottom={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexShrink={1}>
            <Text wrap="truncate-end"><Text color={C.accent}>▌ </Text><Text bold color={C.text}>BENKEI</Text><Text color={C.muted}> · Claude Code</Text></Text>
          </Box>
          <Box flexShrink={0} paddingLeft={1}>{status}</Box>
        </Box>
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexShrink={1}><Text color={C.muted} wrap="truncate-end">{where}</Text></Box>
          {v.kind === 'none' ? null : <Box flexShrink={0} paddingLeft={1}><Text color={C.muted}>{v.at}</Text></Box>}
        </Box>
      </Box>
    )

    const fill = u.percent
    const cells = fill === undefined ? 0 : filled(fill, width)
    const context = section(
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text color={C.muted}>contexto</Text>
          {fill === undefined ? <Text color={C.muted}>sin medir</Text> : <Text color={fillColor(fill)}>{`${fill}%`}</Text>}
        </Box>
        <Text wrap="clip">
          <Text color={fill === undefined ? C.muted : fillColor(fill)}>{'━'.repeat(cells)}</Text>
          <Text color={C.rule}>{'━'.repeat(width - cells)}</Text>
        </Text>
        {u.tokens !== undefined && u.window ? <Text color={C.muted}>{`${Math.round(u.tokens / 1000)}k de ${Math.round(u.window / 1000)}k tokens`}</Text> : null}
      </Box>,
    )

    const pinned =
      p.kind === 'pinned'
        ? section(
            <Box flexDirection="column">
              {title('ENTREGA')}
              {row('entrega', `${p.key} (${p.mode === 'live' ? 'en vivo' : 'en local'})`, C.warn)}
              {row('estado', p.state ?? '…', p.state ? C.value : C.muted)}
              {row('rama', p.branch)}
              {row('servidor', p.url ?? 'parado', p.url ? C.value : C.muted)}
            </Box>,
          )
        : null

    const frame = (children: RenderChildren) => (
      <Box flexDirection="column" width={body} paddingLeft={PAD_LEFT} paddingRight={PAD_RIGHT} backgroundColor={C.background}>
        {header}
        {children}
        {pinned}
        {context}
      </Box>
    )

    if (v.kind === 'none') return frame(section(<Text color={C.muted}>Preguntando a benkei…</Text>))
    if (v.kind === 'down')
      return frame(
        section(
          <Box flexDirection="column">
            {title('SIN CONEXIÓN', C.error)}
            <Text color={C.value}>{v.reason}</Text>
            <Text color={C.muted}>¿Está corriendo el servidor? /benkei:panel para volver a mirar</Text>
          </Box>,
        ),
      )

    const kind = v.actor.kind === 'external_agent' ? 'externo' : v.actor.kind === 'person' ? 'persona' : v.actor.kind
    const supervisors = v.supervisors?.length ? v.supervisors.map(s => said(s, '?')).join(', ') : undefined
    // Who, in one line: `claude (externo) · supervisa Alex Puig · lee+escribe`; where, in the next one:
    // `▶ finance › accountant` (the role in use, else the harness).
    const [roleHarness, roleName] = v.role && v.role.includes('.') ? [v.role.slice(0, v.role.indexOf('.')), v.role.slice(v.role.indexOf('.') + 1)] : [v.harness, v.role]
    const agent = section(
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text bold color={C.text}>{said(v.actor, '?')}</Text>
          <Text color={C.kind.color}>{` (${kind})`}</Text>
          {supervisors ? <Text color={C.muted}>{' · supervisa '}</Text> : null}
          {supervisors ? <Text color={C.value}>{supervisors}</Text> : null}
          <Text color={C.muted}>{' · '}</Text>
          {v.readOnly ? <Text color={C.ok}>lee</Text> : <Text><Text color={C.ok}>lee</Text><Text color={C.muted}>+</Text><Text color={C.warn}>escribe</Text></Text>}
        </Text>
        {roleHarness
          ? <Text color={C.accent} wrap="truncate-end">{`▶ ${roleHarness}${roleName ? ` › ${roleName}` : ''}`}</Text>
          : <Text color={C.muted}>sin harness</Text>}
      </Box>,
    )

    // The one accent of the pane: a coral bar down the left of the task in course, what changes
    // most during a session. The API has no one-sided border, so the bar is a column of `▎`.
    const t = v.task
    const when = t ? started(t.created, new Date()) : undefined
    let task
    if (t) {
      const pill = PILLS[t.state]
      const inner = width - 2
      const p = t.progress
      const lines = 3 + (t.title ? 1 : 0) + (when ? 1 : 0) + (p ? 1 + (p.now ? 1 : 0) + (p.units ? 1 : 0) : 0)
      task = section(
        <Box flexDirection="row">
          <Box width={2} flexShrink={0}><Text color={C.accent}>{Array.from({ length: lines }, () => '▎').join('\n')}</Text></Box>
          <Box flexDirection="column" width={inner} flexShrink={1}>
            {title('TAREA EN CURSO')}
            <Box flexDirection="row" justifyContent="space-between">
              <Box flexShrink={1}><Text bold color={C.text} wrap="truncate-end">{t.key}</Text></Box>
              <Box flexShrink={0} paddingLeft={1}><Text color={pill.color} backgroundColor={pill.background}>{` ${pill.text} `}</Text></Box>
            </Box>
            {t.title ? <Text color={t.state === 'error' ? C.error : C.value} wrap="truncate-end">{t.title}</Text> : null}
            {row('proceso', t.process ?? '?', C.ok)}
            {p ? row('fase', p.phase, C.value) : null}
            {p?.now ? row('ahora', p.now, p.yours ? '#e3a33a' : C.ok) : null}
            {p?.units ? row('partes', p.units, C.value) : null}
            {when ? row('iniciada', <Text><Text bold color={C.text}>{when.at}</Text><Text color={C.muted}>{` · ${when.ago}`}</Text></Text>) : null}
          </Box>
        </Box>,
      )
    } else {
      task = section(
        <Box flexDirection="column">
          {title('TAREA EN CURSO')}
          <Text color={C.muted}>sin tarea</Text>
        </Box>,
      )
    }

    // The next pending tasks of the harness in use, by title; none without a harness.
    const pend = v.pending
    const shown = pend?.names.length ?? 0
    const more = pend ? pend.total.endsWith('+') || Number(pend.total) > shown : false
    const pending = v.harness && pend
      ? section(
          <Box flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between">
              <Box flexShrink={1}>{title('PENDIENTES')}</Box>
              {more ? <Box flexShrink={0} paddingLeft={1}><Text color={C.muted}>{`${shown} de ${pend.total}`}</Text></Box> : null}
            </Box>
            {shown === 0 ? <Text color={C.muted}>ninguna</Text> : null}
            {pend.names.map((name, i) => (
              <Text color={C.value} wrap="truncate-end"><Text color={C.rule}>{`${i + 1} `}</Text>{name}</Text>
            ))}
          </Box>,
        )
      : null

    // What the factory's agents did last; nothing when it could not be read or nothing moved.
    const moved = v.activity?.length
      ? section(
          <Box flexDirection="column">
            {title('AGENTES')}
            {v.activity.map(m => (
              <Text color={C.value} wrap="truncate-end"><Text color={C.muted}>{`${m.at} `}</Text>{m.text}</Text>
            ))}
          </Box>,
        )
      : null

    // What the role in use works on: its pane. A count is a label and its number on the right; a text
    // is the label and its value after it, on the next line when both do not fit.
    const rp = v.pane
    const paneLine = (l: { label: string; value: string; count: boolean }) =>
      l.count
        ? (
            <Box flexDirection="row" justifyContent="space-between">
              <Box flexShrink={1}><Text color={C.muted} wrap="truncate-end">{l.label}</Text></Box>
              <Box flexShrink={0} paddingLeft={1}><Text color={C.value}>{l.value}</Text></Box>
            </Box>
          )
        : l.label.length + 2 + l.value.length <= width
          ? <Text wrap="truncate-end"><Text color={C.text}>{l.label}</Text><Text color={C.muted}>{`  ${l.value}`}</Text></Text>
          : (
              <Box flexDirection="column">
                <Text color={C.text} wrap="truncate-end">{l.label}</Text>
                <Text color={C.muted} wrap="truncate-end">{`  ${l.value}`}</Text>
              </Box>
            )
    const rolePane = rp
      ? section(
          <Box flexDirection="column">
            {title(rp.title.toUpperCase())}
            {rp.lines.length === 0 ? <Text color={C.muted}>nada pendiente</Text> : null}
            {rp.lines.map(paneLine)}
          </Box>,
        )
      : null

    return frame(
      <Box flexDirection="column">
        {agent}
        {rolePane}
        {task}
        {pending}
        {moved}
      </Box>,
    )
  })
}
