# The Claude Code plugin `benkei`

Decision 93. It brings a Benkei 2.0 tenant into any Claude Code session, in any folder:

- **the skill `benkei`** ([`skills/benkei/SKILL.md`](skills/benkei/SKILL.md)): how to drive the
  `benkei` command line — identities, memory, documents, tasks, the harness in use and its functions —
  always asking the person before accepting anything for them;
- **one skill per harness** (`skills/<harness>/SKILL.md`: factory, finance, sales, purchasing, transport,
  laboratory, customers, health): its functions, which ones need a yes, which ones only a person
  runs, its processes and its error codes. Claude picks the one the person's words call for;
- **a pane on the right** (a margin of two columns on each side) that shows who `benkei` works as (agent or person), the company, the
  department, whether the key writes, the harness in use, the role in use (in a session started in a role: `benkei pm`), the task in course (`benkei task use`) with
  its state, what the role in use works on (its pane: `benkei role pane`, decision 155), the next three pending tasks of the harness (by title) and, for a key with a factory role, the last
  moves of the factory's agents (its `activity`), or why it cannot connect. It refreshes after every Bash call that runs `benkei`; `/benkei:panel` opens and
  refreshes it.
- **local work** (factory-pipeline §5): `/dev <key>` claims a delivery, opens `worktrees/<key>` on
  its task branch and pins it for the session (writes outside it are refused, and a Bash command that writes outside is refused as a railing); `/dev <key> live` also starts the
  target's dev server on a port of 7400-7499; `/dev close` stops it and runs the suite;
  `/deliver <key>` runs the tests, pushes and tells the factory. The pane shows the pinned delivery.

The pane only runs `benkei … --json`; it never reads `~/.config/benkei/credentials.env`.

## Install (once)

From a shell, with this repository at `<repo>`:

```bash
claude plugin marketplace add <repo>
claude plugin install benkei@benkei
```

`benkei` must be on the `PATH` of the shell that starts Claude Code:
`export PATH=<repo>/target/debug:$PATH`, best in `~/.bashrc`.

## The harness skills

Each harness keeps its skill next to its code, in `harnesses/<harness>/skills/<harness>/SKILL.md`. Claude Code reads a
plugin's skills only from `plugin/skills/` and does not follow symlinks there (an installed plugin is
also copied to a cache), so they are **copied in**: after changing a harness's skill, run
`bun plugin/scripts/sync-skills.ts` from the repository root and commit both.

## Test

```bash
bun plugin/scripts/sync-skills.ts --check   # the copies of the harness skills are up to date
claude plugin validate plugin
claude plugin test plugin
```

## Files

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | the manifest |
| `hooks/register.tsx` | the pane and the `/benkei:panel` command |
| `hooks/local.ts` | the decisions of local work: `/dev`, `/deliver`, the write guard, the port, the worktree |
| `hooks/register.test.tsx` | its tests (connected, and the server down) |
| `hooks/local.test.ts`, `hooks/dev.test.tsx` | their tests |
| `types/index.d.ts` | what the pane keeps (`benkei.view`) |
| `skills/benkei/SKILL.md` | the skill (it was `crates/cli/skill/SKILL.md`) |
| `skills/<harness>/` | **generated**: a copy of `harnesses/<harness>/skills/<harness>/`; edit the harness's, never this one |
| `scripts/sync-skills.ts` | copies the harness skills in (`--check`: fails if a copy is stale or extra) |

The marketplace that lists it is [`../.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json).

## A company folder

To work for one company from a folder with no code, `bun bin/company-folder.ts ~/Benkei/context
--company "Northwind S.L."` writes a `CLAUDE.md` (Claude as the project manager), enables this plugin
for the folder and sets the harness in use. See [`../company-folder/README.md`](../company-folder/README.md).
