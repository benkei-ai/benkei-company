// The delivery mode of agent-try (plan-harness-day A.2), without its adapters: from where one
// delivery stands, which agents take a turn, what each is told, and when the loop stops. The
// state comes in as data, so the tests run with no network and no CLI. `loop.ts` wires the real I/O.

import { ROLES, type Role } from "./lib.ts";

// ── Options ──────────────────────────────────────────────────────────────────────────────────

export interface DeliveryOptions {
  readonly delivery: string;
  /** The folder whose key reads the delivery's state (default ~/empresas/context). */
  readonly stateCompany: string;
  /** Each role runs in `<companyRoot>-<role>` (default ~/empresas/context-<role>). */
  readonly companyRoot: string;
  readonly rounds: number;
  /** Stop when one round spends this much (USD) or more. */
  readonly budget: number;
  readonly dryRun: boolean;
  /** Live runs only on the TRY project unless this is set (decision 152: trial agents work on TRY). */
  readonly allowReal: boolean;
  readonly models: Readonly<Record<Role, string>>;
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxResultBytes: number;
  /** While only a running job's follow-up can go, refresh it every this many seconds… */
  readonly poll: number;
  /** …for at most this many minutes. */
  readonly wait: number;
}

/** Claude for QA, Tech lead and Improver; Grok for PM and DevOps (plan A.2). */
export const DEFAULT_MODELS: Readonly<Record<Role, string>> = {
  pm: "grok",
  techlead: "claude-sonnet-5-5",
  devops: "grok",
  qa: "claude-sonnet-5-5",
  improver: "claude-sonnet-5-5",
};

export const DELIVERY_USAGE = `Usage: bun tools/agent-try/loop.ts --delivery <KEY> [--dry-run] [--rounds N] [--budget USD]
         [--state-company <dir>] [--company-root <dir>] [--model-<role> <model>] [--allow-real]
         [--max-turns N] [--max-tool-calls N] [--max-result-bytes N] [--poll S] [--wait M]

  Drives the five Factory agents on one delivery, in turn, until it needs a person or is done.
  --delivery        the delivery key (TRY-2); live runs refuse any project but TRY without --allow-real
  --dry-run         reads the delivery's state and prints the plan of turns; no model call, no write
  --rounds          at most this many rounds (default 3)
  --budget          stop when one round spends this many USD or more (default 2)
  --state-company   the folder whose key reads the state (default ~/empresas/context)
  --company-root    each role runs in <root>-<role> (default ~/empresas/context)
  --model-<role>    the model of one role (defaults: pm and devops grok; techlead, qa and
                    improver claude-sonnet-5-5)
  --poll, --wait    while a job runs on the executor (the only step is its follow-up), the loop
                    calls the follow-up itself every --poll seconds (default 30) for at most
                    --wait minutes (default 30), with no model turn
  env AGENT_LLM_URL, AGENT_LLM_KEY_FILE as in run.ts`;

function positiveInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} takes a whole number above 0`);
  return n;
}

const KEY = /^[A-Z][A-Z0-9]*-[0-9]+$/;

export function parseDeliveryArgs(argv: readonly string[], home: string): DeliveryOptions {
  const values = new Map<string, string>();
  let dryRun = false;
  let allowReal = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-real") {
      allowReal = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument \`${arg}\``);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    values.set(arg, value);
    i++;
  }
  const modelFlags = ROLES.map((r) => `--model-${r}`);
  const known = ["--delivery", "--rounds", "--budget", "--state-company", "--company-root", "--max-turns", "--max-tool-calls", "--max-result-bytes", "--poll", "--wait", ...modelFlags];
  for (const flag of values.keys()) if (!known.includes(flag)) throw new Error(`unknown option ${flag}`);

  const delivery = values.get("--delivery");
  if (!delivery || !KEY.test(delivery)) throw new Error("--delivery takes a delivery key such as TRY-2");
  const budgetRaw = values.get("--budget");
  const budget = budgetRaw === undefined ? 2 : Number(budgetRaw);
  if (!Number.isFinite(budget) || budget <= 0) throw new Error("--budget takes a number of USD above 0");
  const models = Object.fromEntries(ROLES.map((r) => [r, values.get(`--model-${r}`) ?? DEFAULT_MODELS[r]])) as Record<Role, string>;
  const int = (flag: string, fallback: number) => (values.has(flag) ? positiveInt(flag, values.get(flag)!) : fallback);
  return {
    delivery,
    stateCompany: values.get("--state-company") ?? `${home}/empresas/context`,
    companyRoot: values.get("--company-root") ?? `${home}/empresas/context`,
    rounds: int("--rounds", 3),
    budget,
    dryRun,
    allowReal,
    models,
    maxTurns: int("--max-turns", 20),
    maxToolCalls: int("--max-tool-calls", 40),
    maxResultBytes: int("--max-result-bytes", 8000),
    poll: int("--poll", 30),
    wait: int("--wait", 30),
  };
}

export function projectOf(delivery: string): string {
  return delivery.slice(0, delivery.lastIndexOf("-"));
}

export function companyFor(options: Pick<DeliveryOptions, "companyRoot">, role: Role): string {
  return `${options.companyRoot}-${role}`;
}

// ── The state of a delivery ─────────────────────────────────────────────────────────────────

export interface NextAction {
  readonly action: string;
  readonly function?: string;
  readonly module?: string | null;
  readonly session?: string;
}

/** The PRD interview (`prd-interview`), read while the PRD is being written. */
export interface Interview {
  readonly state: string;
  /** The open question a person must answer, or null. */
  readonly question: string | null;
  readonly options: readonly string[];
}

export interface DeliveryState {
  readonly delivery: string;
  readonly title: string;
  readonly stage: string;
  readonly substate: string;
  readonly status: string;
  readonly blocked: boolean;
  readonly readyForTechLead: boolean;
  readonly units: { readonly done: number; readonly total: number };
  /** Open person subtasks: the delivery waits on a person while any is here. */
  readonly waiting: readonly unknown[];
  /** What `deliveries-next-step` says can go now. */
  readonly now: readonly NextAction[];
  /** The PRD interview, only read at `idea` and `prd`. */
  readonly interview?: Interview | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function optionText(v: unknown): string {
  if (typeof v === "string") return v;
  const o = obj(v);
  return str(o.label) || str(o.text) || str(o.value) || JSON.stringify(v);
}

/** The `--json` output of `prd-interview`: its state and the open question with its options. */
export function parseInterview(out: string): Interview {
  const i = obj(obj(JSON.parse(out)).output);
  const pending = i.pending;
  const p = obj(pending);
  const question = typeof pending === "string" ? pending : str(p.question) || str(p.text) || null;
  return { state: str(i.state), question, options: Array.isArray(p.options) ? p.options.map(optionText) : [] };
}

/** Whether the PRD interview is read for this substate. */
export function readsInterview(substate: string): boolean {
  return substate === "idea" || substate === "prd";
}

/** Builds the state from the `--json` output of `deliveries-state`, `deliveries-next-step` and `deliveries-get` (and `prd-interview`). */
export function parseDeliveryState(key: string, stateOut: string, nextOut: string, getOut: string, interviewOut?: string): DeliveryState {
  const state = obj(obj(JSON.parse(stateOut)).output);
  if (!state.stage) throw new Error(`deliveries-state for ${key} answered without a stage`);
  const next = obj(obj(JSON.parse(nextOut)).output);
  const get = obj(obj(obj(JSON.parse(getOut)).output).delivery);
  const units = obj(state.units);
  const nextWaiting = Array.isArray(next.waiting) ? next.waiting : [];
  const stateWaiting = Array.isArray(state.waiting) ? state.waiting : [];
  const now = (Array.isArray(next.now) ? next.now : [])
    .map(obj)
    .filter((a) => str(a.delivery, key) === key)
    .map((a) => ({ action: str(a.action), ...(a.function ? { function: str(a.function) } : {}), ...(a.module !== undefined ? { module: (a.module as string | null) ?? null } : {}), ...(typeof a.session === "string" && a.session ? { session: a.session } : {}) }));
  return {
    delivery: key,
    title: str(get.title, key),
    stage: str(state.stage),
    substate: str(state.substate),
    status: str(state.status),
    blocked: state.blocked === true,
    readyForTechLead: state.readyForTechLead === true,
    units: { done: num(units.done), total: num(units.total) },
    waiting: [...stateWaiting, ...nextWaiting],
    now,
    ...(interviewOut === undefined ? {} : { interview: parseInterview(interviewOut) }),
  };
}

/** What counts as movement between rounds. */
export function fingerprint(s: DeliveryState): string {
  const base: unknown[] = [s.stage, s.substate, s.status, s.units.done, s.units.total, s.waiting.length];
  // The interview only counts once read, so a state without it keeps its old fingerprint.
  if (s.interview) base.push(s.interview.state, s.interview.question);
  return JSON.stringify(base);
}

export function isFinished(s: DeliveryState): boolean {
  return s.stage === "done" || s.status !== "open" || s.substate === "done" || s.substate === "cancelled";
}

/** Functions the factory marks "person only": an agent's key cannot run them. */
export const PERSON_ONLY = new Set(["deliveries-move", "deliveries-claim", "deliveries-unclaim", "deliveries-integrated", "deliveries-cancel", "deliveries-archive", "subtasks-drop"]);

/**
 * A person ask is open, or every step the factory says can go now is a person's (a target served
 * `local` waits for a person's `deliveries-claim`, the plugin's /dev).
 */
export function needsPerson(s: DeliveryState): boolean {
  if (s.blocked || s.waiting.length > 0 || openQuestion(s) !== null) return true;
  return s.now.length > 0 && s.now.every((a) => a.function !== undefined && PERSON_ONLY.has(a.function));
}

/** The PRD interview's open question, which only a person answers (through `benkei pm`). */
export function openQuestion(s: DeliveryState): Interview | null {
  return s.interview && s.interview.question ? s.interview : null;
}

/** Follow-ups of a job running on the executor: they only pick up its end. */
export const FOLLOW_UPS = new Set(["sessions-refresh", "prd-refresh"]);

const isFollowUp = (a: NextAction): boolean => a.action === "follow" || (a.function !== undefined && FOLLOW_UPS.has(a.function));

/**
 * A job runs and nothing else can go: every step the factory says can go now is that job's
 * follow-up, or there is none and the PRD interview is still asking with no question yet. A model
 * turn would only call the follow-up, so the loop calls it itself (`followUpCalls`) and waits.
 */
export function waitingOnJob(s: DeliveryState): boolean {
  if (isFinished(s) || needsPerson(s)) return false;
  if (s.now.length > 0) return s.now.every(isFollowUp);
  return s.interview?.state === "asking" || s.interview?.state === "running";
}

export interface FollowUpCall {
  readonly fn: string;
  readonly args: Record<string, unknown>;
}

/** The calls that pick up a running job's end: each session followed, and the PRD while it is written. */
export function followUpCalls(s: DeliveryState): FollowUpCall[] {
  const calls: FollowUpCall[] = [];
  const add = (c: FollowUpCall) => {
    if (!calls.some((x) => x.fn === c.fn && JSON.stringify(x.args) === JSON.stringify(c.args))) calls.push(c);
  };
  for (const a of s.now) {
    if (a.function === "prd-refresh") add({ fn: "prd-refresh", args: { delivery: s.delivery } });
    else if (a.function === "sessions-refresh" || a.action === "follow") add({ fn: "sessions-refresh", args: a.session ? { session: a.session } : {} });
  }
  if (readsInterview(s.substate) || s.interview) add({ fn: "prd-refresh", args: { delivery: s.delivery } });
  return calls;
}

/** The open PRD question in plain words, for the person who answers it. */
export function questionText(s: DeliveryState): string | null {
  const q = openQuestion(s);
  if (!q) return null;
  const lines = [`The PRD interview of ${s.delivery} asks a person:`, "", `  ${q.question}`];
  if (q.options.length) lines.push("", "  Options:", ...q.options.map((o, i) => `    ${i + 1}. ${o}`));
  lines.push("", "Answer it with `benkei pm`; then run the loop again.");
  return `${lines.join("\n")}\n`;
}

// ── Who takes a turn ─────────────────────────────────────────────────────────────────────────

/**
 * The roles that take a turn in one round, from the substate. The PM only gets one while the PRD is
 * being written (`idea`, `prd`): later it answers only when a person routes a question to it, which
 * goes through a person subtask and so already stops the loop. The improver is not here: it has
 * one pass at the end.
 */
export function rolesFor(s: DeliveryState): Role[] {
  if (isFinished(s) || needsPerson(s)) return [];
  switch (s.substate) {
    case "idea":
    case "prd":
      return ["pm"];
    case "spec":
    case "accepted":
    case "coding":
    case "changes":
      return ["techlead"];
    case "review":
      return ["qa", "techlead"];
    case "integrated":
      return ["devops"];
    case "on-staging":
      return ["qa", "devops"];
    case "approved":
      return ["devops"];
    default:
      return [];
  }
}

function where(s: DeliveryState): string {
  const now = s.now.length ? ` The factory says can go now: ${s.now.map((a) => `${a.action}${a.function ? ` (${a.function})` : ""}${a.module ? ` on ${a.module}` : ""}`).join("; ")}.` : "";
  return `Delivery ${s.delivery} ("${s.title}") is at stage ${s.stage}, substate ${s.substate}, units ${s.units.done}/${s.units.total} done.${now}`;
}

const SHARED = "Work on this delivery only. Do one step of your part, then stop and say what you did and what it waits for. If only a person can decide, open the person's task and stop; never answer for a person.";

/** The first message of a role's turn, generated from where the delivery stands. */
export function turnMessage(role: Role, s: DeliveryState): string {
  const head = where(s);
  switch (role) {
    case "pm":
      return `${head} You are asked as PM. Read the delivery and its PRD interview. If the PRD is not written yet, draft it only from what people said, ask a person (subtasks-ask, kind question) for what is missing, and never accept it yourself. ${SHARED}`;
    case "techlead":
      return `${head} You are the Tech lead driving the build. Read the units and the executor sessions first. If the spec is not split yet, propose it. If the spec is approved and units wait, make sure each has its full spec, put them in a sensible order and launch the next one. If a job ended, read sessions-result before anything else; after a red do one thing (sharper spec, split, or ask a person to unblock). Never relaunch a unit without changing its spec. ${SHARED}`;
    case "qa":
      return `${head} You are QA. Read the activity, the sessions and their results, the usertest results and the findings already filed. File one finding per real problem you have evidence for and that is not filed yet, and for each choose fix or ask a person. File nothing when there is nothing new. ${SHARED}`;
    case "devops":
      return `${head} You are DevOps. Read the target, its versions and the open release. When every unit is done and the delivery is not integrated, integrate it; when it is integrated, start or take the target's release and follow staging. For production or a rollback open the person's task (versions-ask) and stop. ${SHARED}`;
    case "improver":
      return `${head} The agents' loop on this delivery has just ended. Read its activity, metrics and incidents. If something went wrong in this loop that no incident explains yet (a stall, a refused call, a hidden question), add at most one incident about it. If what you read shows a pattern worth changing (a lesson, a parameter or a code delivery), file at most one proposal with improvement-propose on project TRY, citing the deliveries, units or metrics you read; otherwise propose nothing. ${SHARED}`;
  }
}

// ── The plan and the stop ────────────────────────────────────────────────────────────────────

export interface PlannedTurn {
  readonly role: Role;
  readonly model: string;
  readonly company: string;
  readonly message: string;
}

export function planRound(s: DeliveryState, options: Pick<DeliveryOptions, "models" | "companyRoot">): PlannedTurn[] {
  return rolesFor(s).map((role) => ({ role, model: options.models[role], company: companyFor(options, role), message: turnMessage(role, s) }));
}

export function improverTurn(s: DeliveryState, options: Pick<DeliveryOptions, "models" | "companyRoot">): PlannedTurn {
  return { role: "improver", model: options.models.improver, company: companyFor(options, "improver"), message: turnMessage("improver", s) };
}

export type LoopStop = "done" | "needs_person" | "no_movement" | "no_role" | "budget" | "rounds" | "model_error" | "job_running";

/** Why the loop stops before a round, or null to go on. */
export function stopBefore(s: DeliveryState): LoopStop | null {
  if (isFinished(s)) return "done";
  if (needsPerson(s)) return "needs_person";
  if (rolesFor(s).length === 0) return "no_role";
  return null;
}

export function dryRunPlan(s: DeliveryState, options: DeliveryOptions): string {
  const waiting = waitingOnJob(s);
  const stop = waiting ? null : stopBefore(s);
  const turns = stop || waiting ? [] : planRound(s, options);
  const lines = [
    `# Dry run: the agents' loop on ${s.delivery} ("${s.title}")`,
    `stage ${s.stage}, substate ${s.substate}, status ${s.status}, units ${s.units.done}/${s.units.total}, ${s.blocked ? "blocked" : "not blocked"}, ${s.waiting.length} waiting on a person`,
    `at most ${options.rounds} rounds, ${options.budget} USD per round; state read in ${options.stateCompany}`,
    "No model call and no write were made.",
    "",
  ];
  if (stop) {
    lines.push(`## Round 1: no turn (${stop})`);
    const question = questionText(s);
    if (question) lines.push("", question.trimEnd());
    else if (stop === "needs_person" && !s.blocked && s.waiting.length === 0) lines.push("", `Only a person's step can go now: ${s.now.map((a) => a.function).join(", ")}.`);
  }
  else if (waitingOnJob(s)) {
    lines.push("## Round 1: wait for the running job first, no model turn", "", `every ${options.poll} s, at most ${options.wait} min: ${followUpCalls(s).map((c) => `${c.fn} ${JSON.stringify(c.args)}`).join("; ")}`);
  }
  else {
    lines.push(`## Round 1 (${turns.length} turn${turns.length === 1 ? "" : "s"})`);
    turns.forEach((t, i) => lines.push("", `${i + 1}. ${t.role} on ${t.model}, in ${t.company}`, `   ${t.message}`));
    lines.push("", "Later rounds are planned from the state each round leaves.");
  }
  const end = improverTurn(s, options);
  lines.push("", "## At the end", "", `improver on ${end.model}, in ${end.company}: one pass`);
  if (!options.allowReal && projectOf(s.delivery) !== "TRY") lines.push("", `A live run refuses ${s.delivery}: trial agents work on TRY only (decision 152); --allow-real lifts it.`);
  return `${lines.join("\n")}\n`;
}
