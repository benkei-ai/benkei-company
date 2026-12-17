import { expect, test } from 'claude-code/testing'

// `/dev`, the write guard, the pane and `/deliver`, with `benkei`, `git`, `ss` and the dev server
// answered by the test (factory-pipeline §5, piece 7).

const PANE = {
  plugin: 'benkei',
  component: 'Pane',
  requestId: 'benkei',
  props: { title: 'Benkei', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

type Ran = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: false; isStderrTruncated: false }
const out = (stdout: string, exitCode = 0): { value: Ran } => ({ value: { exitCode, stdout, stderr: exitCode ? 'failed' : '', isStdoutTruncated: false, isStderrTruncated: false } })
const output = (o: unknown) => out(JSON.stringify({ output: o }))

const FILE = JSON.stringify({ suite: 'bun test', dev: { command: 'bun run dev', port: 3000 }, modules: [{ name: 'home', paths: ['site/home/'], test: 'bun test site/home' }] })

/** The world of a test: what each command answers, and what was run. */
function world(servedBy: 'executor' | 'local') {
  const calls: string[][] = []
  const factory: { fn: string; args: Record<string, unknown> }[] = []
  let worktreeMade = false
  const answer = (argv: readonly string[]) => {
    calls.push([...argv])
    const [bin, ...rest] = argv
    if (bin === 'benkei' && rest[0] === 'harness' && rest[1] === 'call') {
      const fn = rest[2] as string
      const args = JSON.parse(rest[3] as string)
      factory.push({ fn, args })
      if (fn === 'deliveries-claim')
        return output({ claim: { person: 'jane', mode: args.mode, modules: ['home'] }, refreshed: false, delivery: { key: 'CTX-1', task: 't-1' }, target: { repository: 'acme/site', integrationBranch: 'release/next', defaultBranch: 'main', servedBy }, holds: [] })
      if (fn === 'deliveries-state') return output({ state: 'building', substate: 'coding', blocked: false })
      if (fn === 'deliveries-integrated')
        return output({ state: { state: 'staging', substate: servedBy === 'executor' ? 'coding' : 'integrated' }, session: servedBy === 'executor' ? { job: 'j-1' } : null })
      return output({})
    }
    if (bin === 'benkei') return out('', 2)
    if (bin === 'ss') return out('LISTEN 0 4096 127.0.0.1:7400 0.0.0.0:*\n')
    if (bin === 'sh') return out('ok')
    if (bin === 'git') {
      const line = rest.join(' ')
      if (line === 'rev-parse --show-toplevel') return out('/repo\n')
      if (line.startsWith('-C /repo/worktrees/CTX-1 rev-parse')) return worktreeMade ? out('task/t-1\n') : out('', 128)
      if (line.startsWith('rev-parse --verify --quiet refs/remotes/origin/release/next')) return out('abc\n')
      if (line.startsWith('rev-parse --verify')) return out('', 1)
      if (line.startsWith('worktree add --no-track')) {
        worktreeMade = true
        return out('')
      }
      if (line === 'show origin/main:benkei.target.json') return out(FILE)
      if (line === 'status --porcelain') return out('')
      if (line.startsWith('diff --name-only')) return out('site/home/index.html\n')
      if (line === 'rev-parse HEAD') return out('0123456789abcdef0123456789abcdef01234567\n')
      return out('')
    }
    return out('', 127)
  }
  return { calls, factory, answer }
}

test('/dev live claims, opens the worktree on the task branch, starts the server and pins it', async ($, on) => {
  const w = world('executor')
  let stop: () => void = () => undefined
  const stopped = new Promise<void>(resolve => (stop = resolve))
  const spawned: { argv: readonly string[]; cwd?: string; env?: Record<string, string> }[] = []
  on('process.run', (_, e) => w.answer(e.argv))
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, cwd: e.cwd, env: e.env })
    yield { stream: 'stdout' as const, text: 'listening\n' }
    await stopped
    return { value: { code: 0, signal: null } }
  })
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', () => ({ value: '/home/jane' }))
  on('tool.call', () => ({ result: {} }))
  on('ui.open', () => ({ value: { isPlaced: true } }))

  const opened = await $.command.run({ command: 'dev', args: 'CTX-1 live' } as never)
  expect(opened.text?.includes('/repo/worktrees/CTX-1')).toBe(true)
  expect(opened.text?.includes('http://localhost:7401')).toBe(true)
  // Claimed live, the worktree made from the integration branch, the port given back to the claim.
  expect(w.factory[0]).toEqual({ fn: 'deliveries-claim', args: { delivery: 'CTX-1', mode: 'live' } })
  expect(w.calls.some(c => c.join(' ') === 'git worktree add --no-track -b task/t-1 /repo/worktrees/CTX-1 origin/release/next')).toBe(true)
  expect(spawned[0]).toEqual({ argv: ['sh', '-c', 'bun run dev'], cwd: '/repo/worktrees/CTX-1', env: { PORT: '7401' } })
  expect(w.factory.some(f => f.fn === 'deliveries-claim' && f.args.port === 7401)).toBe(true)

  // The write guard: inside the worktree yes, elsewhere no.
  const inside = await $.tool.call({ tool: 'Write', file_path: '/repo/worktrees/CTX-1/site/home/a.html', content: 'x' } as never)
  expect('deny' in inside).toBe(false)
  const outside = await $.tool.call({ tool: 'Edit', file_path: '/repo/site/home/a.html', old_string: 'a', new_string: 'b' } as never)
  expect((outside as { deny?: string }).deny?.includes('/repo/worktrees/CTX-1')).toBe(true)

  // The pane shows the delivery, its state and the live port.
  await $.command.run({ command: 'panel', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /CTX-1/ }))?.text).toBe('CTX-1 (en vivo)')
  expect((await ui.find({ type: 'Text', text: /localhost/ }))?.text).toBe('http://localhost:7401')
  await ui.unmount()

  // /deliver: tests of the touched module and the suite, push the task branch, then the factory.
  const delivered = await $.command.run({ command: 'deliver', args: 'CTX-1' } as never)
  expect(delivered.text?.includes('CTX-1 is delivered')).toBe(true)
  expect(w.calls.some(c => c.join(' ') === 'sh -c bun test site/home')).toBe(true)
  expect(w.calls.some(c => c.join(' ') === 'git push origin task/t-1:refs/heads/task/t-1')).toBe(true)
  expect(w.factory.at(-1)).toEqual({ fn: 'deliveries-integrated', args: { delivery: 'CTX-1', commit: '0123456789abcdef0123456789abcdef01234567' } })
  // No force, ever.
  expect(w.calls.some(c => c.includes('--force') && c[1] === 'push')).toBe(false)
  // Unpinned: the guard says nothing again.
  const free = await $.tool.call({ tool: 'Write', file_path: '/repo/site/x', content: 'x' } as never)
  expect('deny' in free).toBe(false)
  stop()
})

test('/deliver on a local target merges --no-ff into the integration branch first', async ($, on) => {
  const w = world('local')
  on('process.run', (_, e) => w.answer(e.argv))
  on('session.cwd', () => ({ value: '/repo' }))
  await $.command.run({ command: 'dev', args: 'CTX-1' } as never)
  expect(w.factory[0]?.args.mode).toBe('worker')
  const delivered = await $.command.run({ command: 'deliver', args: 'CTX-1' } as never)
  expect(delivered.text?.includes('Merged into release/next')).toBe(true)
  const lines = w.calls.map(c => c.join(' '))
  expect(lines.includes('git worktree add --detach /repo/worktrees/.deliver-CTX-1 origin/release/next')).toBe(true)
  expect(lines.includes('git merge --no-ff --no-edit -m Merge task/t-1 (CTX-1) task/t-1')).toBe(true)
  expect(lines.includes('git push origin HEAD:refs/heads/release/next')).toBe(true)
  expect(lines.includes('git worktree remove --force /repo/worktrees/.deliver-CTX-1')).toBe(true)
  expect(w.factory.at(-1)?.fn).toBe('deliveries-integrated')
})

test('/dev close runs the suite, unpins and keeps the claim unless asked', async ($, on) => {
  const w = world('executor')
  on('process.run', (_, e) => w.answer(e.argv))
  on('session.cwd', () => ({ value: '/repo' }))
  expect((await $.command.run({ command: 'dev', args: 'close' } as never)).text).toBe('No delivery is pinned in this session.')
  await $.command.run({ command: 'dev', args: 'CTX-1' } as never)
  const other = await $.command.run({ command: 'dev', args: 'CTX-2' } as never)
  expect(other.text?.includes('CTX-1 is pinned')).toBe(true)
  const closed = await $.command.run({ command: 'dev', args: 'close --unclaim' } as never)
  expect(closed.text?.includes('The suite is green.')).toBe(true)
  expect(w.factory.at(-1)).toEqual({ fn: 'deliveries-unclaim', args: { delivery: 'CTX-1' } })
  expect((await $.command.run({ command: 'dev', args: '' } as never)).text?.startsWith('No delivery is pinned')).toBe(true)
})

test('while pinned, a Bash command that writes outside the worktree is refused', async ($, on) => {
  const w = world('executor')
  on('process.run', (_, e) => w.answer(e.argv))
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', () => ({ value: '/home/jane' }))
  on('tool.call', () => ({ result: {} }))
  const free = await $.tool.call({ tool: 'Bash', command: 'echo x > /repo/a.txt' } as never)
  expect('deny' in free).toBe(false)
  await $.command.run({ command: 'dev', args: 'CTX-1' } as never)
  const outside = await $.tool.call({ tool: 'Bash', command: 'echo x > /repo/a.txt' } as never)
  expect((outside as { deny?: string }).deny?.includes('/repo/worktrees/CTX-1')).toBe(true)
  const inside = await $.tool.call({ tool: 'Bash', command: 'cd /repo/worktrees/CTX-1 && echo x > a.txt && git commit -qam x' } as never)
  expect('deny' in inside).toBe(false)
  // Claude Code's settings and hooks, while pinned: neither by Bash nor by Write.
  const settings = await $.tool.call({ tool: 'Write', file_path: '/home/jane/.claude/settings.json', content: '{}' } as never)
  expect('deny' in settings).toBe(true)
  const hooks = await $.tool.call({ tool: 'Bash', command: 'cp x.sh ~/.claude/hooks/' } as never)
  expect('deny' in hooks).toBe(true)
  const memory = await $.tool.call({ tool: 'Write', file_path: '/home/jane/.claude/projects/m.md', content: 'x' } as never)
  expect('deny' in memory).toBe(false)
})

test('a claim answered without a valid task opens nothing and is given back', async ($, on) => {
  const w = world('executor')
  on('process.run', (_, e) => {
    const [bin, , , fn] = e.argv
    if (bin === 'benkei' && fn === 'deliveries-claim') {
      w.factory.push({ fn, args: {} })
      return output({ delivery: { key: 'CTX-1' }, target: { servedBy: 'executor' } })
    }
    return w.answer(e.argv)
  })
  on('session.cwd', () => ({ value: '/repo' }))
  const opened = await $.command.run({ command: 'dev', args: 'CTX-1' } as never)
  expect(opened.text?.includes('without a valid task')).toBe(true)
  expect(w.calls.some(c => c.join(' ').includes('task/undefined'))).toBe(false)
  expect(w.calls.some(c => c[0] === 'git' && c[1] === 'worktree')).toBe(false)
  expect(w.factory.at(-1)?.fn).toBe('deliveries-unclaim')
  expect((await $.command.run({ command: 'dev', args: '' } as never)).text?.startsWith('No delivery is pinned')).toBe(true)
})

test('/deliver: a git diff that fails is an error, not "nothing to deliver"', async ($, on) => {
  const w = world('executor')
  on('process.run', (_, e) => (e.argv[0] === 'git' && e.argv[1] === 'diff' ? out('', 128) : w.answer(e.argv)))
  on('session.cwd', () => ({ value: '/repo' }))
  await $.command.run({ command: 'dev', args: 'CTX-1' } as never)
  const said = await $.command.run({ command: 'deliver', args: 'CTX-1' } as never)
  expect(said.text?.includes('Could not compare')).toBe(true)
  expect(said.text?.includes('nothing to deliver')).toBe(false)
  expect(w.calls.some(c => c[0] === 'git' && c[1] === 'push')).toBe(false)
})
