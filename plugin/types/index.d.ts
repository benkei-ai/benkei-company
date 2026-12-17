/** One named thing of the tenant: its id and, when the gate gave it, its name. */
export type Named = { id: string; name?: string }

/** What the pane shows: the last answer of `benkei whoami`, or why there is none. */
export type View =
  | { kind: 'none' }
  | { kind: 'down'; reason: string; at: string }
  | {
      kind: 'up'
      at: string
      actor: Named & { kind: string }
      company: Named
      department?: Named
      roles: string[]
      /** The role in use (`whoami` `role`): every call is narrowed to it, as in a session started by `benkei pm`; absent when none is. */
      role?: string
      readOnly: boolean
      harness?: string
      identity?: Named
      /** The people who answer for the agent (whoami supervisors, cli 2026-12-11). */
      supervisors?: Named[]
      /** The pending tasks of the harness in use (tasks I54), the task in course left out; absent without a harness. */
      pending?: Pending
      /** The task in course (`benkei task use`, read back by `whoami --json`); absent when none is set or it is closed or gone. */
      task?: Current
      /** What the factory's agents did last (`activity`), newest first; absent when it could not be read. */
      activity?: Moved[]
      /** What the role in use works on (`benkei role pane`, decision 155); absent without a role, or when its harness declares no pane. */
      pane?: RolePane
    }

/**
 * The pane of a role (decision 155): its title and its lines, each a label and a value, at most
 * eight. `count`: the value was a number (drawn on the right); a line that counts zero is left out.
 */
export type RolePane = { title: string; lines: { label: string; value: string; count: boolean }[] }

/** One line of the agents' activity: when (`10:21`, or `10/12` another day) and what, in plain words. */
export type Moved = { at: string; text: string }

/** How the pane colours the task in course: blue, amber or red. */
export type TaskState = 'running' | 'blocked' | 'waiting' | 'error'

/** The task in course, as the pane shows it. */
export type Current = {
  id: string
  /** The key of the task (`TSK-1042`), or its id when it could not be read. */
  key: string
  /** `data.title`; on an error, why it could not be read. */
  title?: string
  /** `finance.review-load`. */
  process?: string
  state: TaskState
  /** When the task was created (RFC 3339). */
  created?: string
  /** A factory delivery: where it is and what happens now, in plain words. */
  progress?: Progress
}

/** How a factory delivery goes, as the pane says it. */
export type Progress = {
  /** `programando`, `en staging`… */
  phase: string
  /** What happens now: `trabajando`, `te espera: elegir carril`… */
  now?: string
  /** `1 de 3`, when it has units. */
  units?: string
  /** Something waits for the person. */
  yours: boolean
}

/** The pending tasks of the harness in use: the first ones, by title (their key without one), and how many there are. */
export type Pending = {
  names: string[]
  /** How many there are: `12`, or `50+` past one page. */
  total: string
}

/**
 * The delivery this session works locally (`/dev <key>`, factory-pipeline §5): the write guard
 * keeps every write inside its worktree while it is pinned.
 */
export type Pin =
  | { kind: 'none' }
  | {
      kind: 'pinned'
      /** `CTX-3`. */
      key: string
      /** The engine task of the delivery: the branch is `task/<task>`. */
      task: string
      worktree: string
      branch: string
      mode: 'worker' | 'live'
      /** Whether the executor serves the target (then `/deliver` pushes the task branch). */
      executor: boolean
      integration: string
      defaultBranch: string
      /** `Building · coding`, as `deliveries-state` last said. */
      state?: string
      /** The dev server of live mode, while it runs. */
      port?: number
      url?: string
    }

/** How full the context window of this session is, as the status line reads it. */
export type Usage = { percent?: number; tokens?: number; window?: number }

declare module 'claude-code' {
  interface PluginState {
    benkei: { view: Shaped<View>; pin: Shaped<Pin>; usage: Shaped<Usage> }
  }
}
