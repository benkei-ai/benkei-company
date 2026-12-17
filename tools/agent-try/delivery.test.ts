import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODELS, type DeliveryState, dryRunPlan, fingerprint, followUpCalls, parseDeliveryArgs, parseDeliveryState, planRound, questionText, rolesFor, stopBefore, waitingOnJob } from "./delivery.ts";
import type { RunOutput, Runner } from "./lib.ts";
import { main } from "./run.ts";

const HOME = "/home/someone";

function state(over: Partial<DeliveryState> = {}): DeliveryState {
  return { delivery: "TRY-2", title: "Contact form", stage: "building", substate: "accepted", status: "open", blocked: false, readyForTechLead: false, units: { done: 0, total: 1 }, waiting: [], now: [], ...over };
}

const out = (output: unknown) => JSON.stringify({ output });

describe("options", () => {
  test("defaults: 3 rounds, 2 USD, Claude for qa/techlead/improver and Grok for pm/devops", () => {
    const o = parseDeliveryArgs(["--delivery", "TRY-2"], HOME);
    expect(o.rounds).toBe(3);
    expect(o.budget).toBe(2);
    expect(o.models).toEqual(DEFAULT_MODELS);
    expect(o.models.qa).toBe("claude-sonnet-5-5");
    expect(o.models.devops).toBe("grok");
    expect(o.stateCompany).toBe(`${HOME}/empresas/context`);
    expect(o.companyRoot).toBe(`${HOME}/empresas/context`);
    expect([o.poll, o.wait]).toEqual([30, 30]);
    expect(parseDeliveryArgs(["--delivery", "TRY-2", "--poll", "5", "--wait", "2"], HOME)).toMatchObject({ poll: 5, wait: 2 });
  });
  test("flags", () => {
    const o = parseDeliveryArgs(["--delivery", "TRY-2", "--rounds", "1", "--budget", "0.5", "--model-pm", "agent", "--dry-run"], HOME);
    expect([o.rounds, o.budget, o.models.pm, o.dryRun]).toEqual([1, 0.5, "agent", true]);
  });
  test("refuses bad input", () => {
    expect(() => parseDeliveryArgs([], HOME)).toThrow("--delivery");
    expect(() => parseDeliveryArgs(["--delivery", "try"], HOME)).toThrow("--delivery");
    expect(() => parseDeliveryArgs(["--delivery", "TRY-2", "--budget", "0"], HOME)).toThrow("--budget");
    expect(() => parseDeliveryArgs(["--delivery", "TRY-2", "--model-boss", "x"], HOME)).toThrow("unknown option");
  });
});

describe("state and plan", () => {
  test("parses the three reads", () => {
    const s = parseDeliveryState(
      "TRY-2",
      out({ blocked: false, stage: "building", substate: "accepted", status: "open", readyForTechLead: false, units: { done: 0, total: 1 }, waiting: [] }),
      out({ now: [{ action: "work-local", delivery: "TRY-2", function: "deliveries-claim", module: "contact" }, { action: "x", delivery: "TRY-9" }], waiting: [] }),
      out({ delivery: { key: "TRY-2", title: "Contact form" } }),
    );
    expect(s).toEqual(state({ now: [{ action: "work-local", function: "deliveries-claim", module: "contact" }] }));
  });

  test("roles by substate", () => {
    expect(rolesFor(state({ substate: "prd" }))).toEqual(["pm"]);
    expect(rolesFor(state({ substate: "accepted" }))).toEqual(["techlead"]);
    expect(rolesFor(state({ substate: "coding" }))).toEqual(["techlead"]);
    expect(rolesFor(state({ substate: "review" }))).toEqual(["qa", "techlead"]);
    expect(rolesFor(state({ substate: "integrated" }))).toEqual(["devops"]);
    expect(rolesFor(state({ substate: "on-staging" }))).toEqual(["qa", "devops"]);
  });

  test("a person ask or the end stops before any turn", () => {
    expect(stopBefore(state({ waiting: [{ task: "t" }] }))).toBe("needs_person");
    expect(stopBefore(state({ blocked: true }))).toBe("needs_person");
    expect(stopBefore(state({ stage: "done", substate: "done" }))).toBe("done");
    expect(stopBefore(state({ status: "closed" }))).toBe("done");
    expect(stopBefore(state())).toBeNull();
    // A target served local: the only step is a person's claim (/dev).
    expect(stopBefore(state({ now: [{ action: "work-local", function: "deliveries-claim", module: "contact" }] }))).toBe("needs_person");
    expect(stopBefore(state({ now: [{ action: "work-local", function: "deliveries-claim" }, { action: "launch", function: "subtasks-launch" }] }))).toBeNull();
  });

  test("the plan puts each role in its own folder with its model and a message from the state", () => {
    const [t] = planRound(state(), parseDeliveryArgs(["--delivery", "TRY-2"], HOME));
    expect(t!.role).toBe("techlead");
    expect(t!.company).toBe(`${HOME}/empresas/context-techlead`);
    expect(t!.model).toBe("claude-sonnet-5-5");
    expect(t!.message).toContain("TRY-2");
    expect(t!.message).toContain("substate accepted");
  });

  test("fingerprint moves with the substate and the units", () => {
    expect(fingerprint(state())).toBe(fingerprint(state()));
    expect(fingerprint(state({ substate: "coding" }))).not.toBe(fingerprint(state()));
    expect(fingerprint(state({ units: { done: 1, total: 1 } }))).not.toBe(fingerprint(state()));
  });

  test("the dry run warns on a real delivery", () => {
    const o = parseDeliveryArgs(["--delivery", "CTX-7", "--dry-run"], HOME);
    expect(dryRunPlan(state({ delivery: "CTX-7" }), o)).toContain("refuses CTX-7");
  });
});

// ── The loop end to end, with a fake `benkei` and a fake model ────────────────────────────────

interface Fake {
  readonly run: Runner;
  readonly calls: { argv: readonly string[]; cwd: string }[];
}

/** A fake `benkei`: the state reads answer `states` in turn (the last one repeats); tools come from a list. */
function fakeBenkei(states: Partial<DeliveryState>[]): Fake {
  const calls: Fake["calls"] = [];
  let reads = 0;
  const run: Runner = async (argv, cwd): Promise<RunOutput> => {
    calls.push({ argv, cwd });
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (argv[1] === "tools") return ok(JSON.stringify([{ type: "function", function: { name: "factory__subtasks-list", parameters: { type: "object" } } }]));
    const fn = argv[3];
    if (fn === "deliveries-state") {
      const s = state(states[Math.min(reads++, states.length - 1)]);
      return ok(out({ blocked: s.blocked, stage: s.stage, substate: s.substate, status: s.status, readyForTechLead: false, units: s.units, waiting: s.waiting }));
    }
    const last = state(states[Math.min(reads - 1, states.length - 1)]);
    if (fn === "deliveries-next-step") return ok(out({ now: last.now.map((a) => ({ delivery: "TRY-2", ...a })), waiting: [] }));
    if (fn === "prd-interview") return ok(out({ state: last.interview?.state ?? "asking", pending: last.interview?.question ? { question: last.interview.question, options: last.interview.options.map((label) => ({ label })) } : null, turns: [] }));
    if (fn === "prd-refresh" || fn === "sessions-refresh") return ok(out({ outcome: "running" }));
    if (fn === "deliveries-get") return ok(out({ delivery: { key: "TRY-2", title: "Contact form" } }));
    return ok(out({ subtasks: [] }));
  };
  return { run, calls };
}

/** A fake model: one tool call, then a final answer; each answer costs `cost`. */
function fakeFetch(cost: number): typeof fetch {
  let n = 0;
  return (async () => {
    const message = n++ % 2 === 0
      ? { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name: "factory__subtasks-list", arguments: '{"delivery":"TRY-2"}' } }] }
      : { role: "assistant", content: "Read the units; nothing to launch." };
    return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { headers: { "x-litellm-response-cost": String(cost) } });
  }) as unknown as typeof fetch;
}

function setup(states: Partial<DeliveryState>[], cost = 0.01, sleeps: number[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "agent-try-delivery-"));
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, "sk-test-secret-value-123\n");
  const benkei = fakeBenkei(states);
  const printed: string[] = [];
  const deps = { run: benkei.run, fetch: fakeFetch(cost), env: { AGENT_LLM_KEY_FILE: keyFile }, out: (t: string) => printed.push(t), runsDir: join(dir, "runs"), now: () => new Date("2026-12-16T12:00:00Z"), sleep: async (ms: number) => void sleeps.push(ms) };
  return { dir, benkei, printed, deps };
}

function summaryLines(runsDir: string): Record<string, unknown>[] {
  const file = readdirSync(runsDir).find((f) => /delivery-TRY-2\.jsonl$/.test(f))!;
  return readFileSync(join(runsDir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("the loop", () => {
  test("dry run reads the state and calls no model", async () => {
    const { deps, printed, benkei } = setup([{}]);
    expect(await main(["--delivery", "TRY-2", "--dry-run"], deps)).toBe(0);
    expect(printed.join("")).toContain("1. techlead on claude-sonnet-5-5");
    expect(benkei.calls.every((c) => c.argv[1] === "harness" && c.argv[3]!.startsWith("deliveries-"))).toBe(true);
  });

  test("a live run refuses a real delivery", async () => {
    const { deps } = setup([{ delivery: "CTX-7" }]);
    await expect(main(["--delivery", "CTX-7"], deps)).rejects.toThrow("TRY only");
  });

  test("no movement after a round stops it; the improver has one pass; turns and rounds are logged", async () => {
    const { deps, benkei } = setup([{}]);
    expect(await main(["--delivery", "TRY-2", "--rounds", "3"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.map((l) => l.event)).toEqual(["start", "round", "improver", "end"]);
    expect(lines[1]!.stop).toBe("no_movement");
    expect(lines[3]!.stop).toBe("no_movement");
    expect(readdirSync(deps.runsDir).filter((f) => /-r1-techlead-/.test(f))).toHaveLength(1);
    expect(readdirSync(deps.runsDir).filter((f) => /-r0-improver-/.test(f))).toHaveLength(1);
    // Each role ran in its own folder.
    const toolCwds = benkei.calls.filter((c) => c.argv[1] === "tools").map((c) => c.cwd);
    expect(toolCwds).toEqual([`${homedir()}/empresas/context-techlead`, `${homedir()}/empresas/context-improver`]);
    // The key never reaches a transcript.
    for (const f of readdirSync(deps.runsDir)) expect(readFileSync(join(deps.runsDir, f), "utf8")).not.toContain("sk-test-secret-value-123");
  });

  test("moving state goes on to the next round; a person ask stops it", async () => {
    // reads: start, after r1 turn (coding), r2 start uses that, after r2 turn (waiting on a person)
    const { deps } = setup([{}, { substate: "coding" }, { substate: "coding", waiting: [{ task: "ask" }] }]);
    expect(await main(["--delivery", "TRY-2", "--rounds", "5"], deps)).toBe(0);
    const rounds = summaryLines(deps.runsDir).filter((l) => l.event === "round");
    expect(rounds.map((r) => [r.moved, r.stop])).toEqual([[true, null], [true, "needs_person"]]);
  });

  test("the budget stops the round and skips the improver", async () => {
    const { deps } = setup([{}, { substate: "coding" }], 1.5);
    expect(await main(["--delivery", "TRY-2", "--budget", "2"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.find((l) => l.event === "round")!.stop).toBe("budget");
    expect(lines.some((l) => l.event === "improver")).toBe(false);
  });

  test("--rounds caps the loop", async () => {
    const { deps } = setup([{}, { substate: "coding" }, { substate: "coding", units: { done: 1, total: 1 } }, { substate: "integrated", units: { done: 1, total: 1 } }]);
    expect(await main(["--delivery", "TRY-2", "--rounds", "1"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.filter((l) => l.event === "round")).toHaveLength(1);
    expect(lines.at(-1)!.stop).toBe("rounds");
  });
});

// ── A job running on the executor, and the PRD interview's open question ───────────────────────

const FOLLOW = { action: "follow", function: "sessions-refresh", module: null, session: "s-1" };
const ASKING = { state: "asking", question: null, options: [] };
const QUESTION = { state: "asking", question: "Should the badge count tasks of every company?", options: ["Only this company", "Every company"] };

describe("a running job", () => {
  test("only follow-ups can go: wait, no turn; the follow-up calls are the session and the PRD", () => {
    const s = state({ stage: "prd", substate: "prd", now: [FOLLOW], interview: ASKING });
    expect(waitingOnJob(s)).toBe(true);
    expect(followUpCalls(s)).toEqual([{ fn: "sessions-refresh", args: { session: "s-1" } }, { fn: "prd-refresh", args: { delivery: "TRY-2" } }]);
    expect(waitingOnJob(state({ now: [{ action: "follow", function: "sessions-refresh" }] }))).toBe(true);
    expect(followUpCalls(state({ now: [{ action: "follow", function: "sessions-refresh" }] }))).toEqual([{ fn: "sessions-refresh", args: {} }]);
    // The interview still asking with nothing else to do is a running job too.
    expect(waitingOnJob(state({ substate: "prd", interview: ASKING }))).toBe(true);
    // Anything else that can go is a turn.
    expect(waitingOnJob(state({ now: [FOLLOW, { action: "launch", function: "subtasks-launch" }] }))).toBe(false);
    expect(waitingOnJob(state())).toBe(false);
  });

  test("an open PRD question needs a person, printed plainly with its options", () => {
    const s = parseDeliveryState(
      "TRY-2",
      out({ stage: "prd", substate: "prd", status: "open", units: { done: 0, total: 0 }, waiting: [] }),
      out({ now: [], waiting: [] }),
      out({ delivery: { title: "Badge" } }),
      out({ state: "asking", pending: { question: QUESTION.question, options: [{ label: "Only this company" }, "Every company"] } }),
    );
    expect(s.interview).toEqual(QUESTION);
    expect(stopBefore(s)).toBe("needs_person");
    expect(waitingOnJob(s)).toBe(false);
    const text = questionText(s)!;
    expect(text).toContain(QUESTION.question);
    expect(text).toContain("1. Only this company");
    expect(text).toContain("2. Every company");
    expect(text).toContain("benkei pm");
    expect(dryRunPlan(s, parseDeliveryArgs(["--delivery", "TRY-2"], HOME))).toContain(QUESTION.question);
  });

  test("the loop polls the follow-ups with no model turn and goes on when the state moves", async () => {
    const sleeps: number[] = [];
    const prd = { stage: "prd", substate: "prd" };
    // start: job running; poll 1: still running; poll 2: the job ended (coding moves on to a turn), then the turn changes nothing.
    const { deps, benkei, printed } = setup([{ ...prd, now: [FOLLOW], interview: ASKING }, { ...prd, now: [FOLLOW], interview: ASKING }, { substate: "spec" }], 0.01, sleeps);
    expect(await main(["--delivery", "TRY-2", "--rounds", "1", "--poll", "10", "--wait", "1"], deps)).toBe(0);
    const fns = benkei.calls.map((c) => c.argv[3]);
    expect(fns.filter((f) => f === "sessions-refresh")).toHaveLength(2);
    expect(fns.filter((f) => f === "prd-refresh")).toHaveLength(2);
    expect(benkei.calls.find((c) => c.argv[3] === "sessions-refresh")!.argv[4]).toBe('{"session":"s-1"}');
    expect(benkei.calls.find((c) => c.argv[3] === "prd-refresh")!.argv[4]).toBe('{"delivery":"TRY-2"}');
    expect(sleeps).toEqual([10_000]);
    const lines = summaryLines(deps.runsDir);
    expect(lines.map((l) => l.event)).toEqual(["start", "wait", "round", "improver", "end"]);
    expect(lines[1]).toMatchObject({ polls: 2, moved: true });
    // The round's one turn was the Tech lead's, after the wait; none for the PM while the job ran.
    expect(readdirSync(deps.runsDir).filter((f) => /-r1-/.test(f)).map((f) => f.includes("techlead"))).toEqual([true]);
    expect(printed.join("")).toContain("no model turn");
  });

  test("a turn that leaves a running job is not no_movement: the next round waits for it", async () => {
    const prd = { stage: "prd", substate: "prd" };
    const { deps } = setup([{ ...prd, now: [{ action: "prd", function: "prd-start" }], interview: ASKING }, { ...prd, now: [FOLLOW], interview: ASKING }, { ...prd, interview: QUESTION }]);
    expect(await main(["--delivery", "TRY-2", "--rounds", "3"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.map((l) => l.event)).toEqual(["start", "round", "wait", "improver", "end"]);
    expect(lines[1]!.stop).toBeNull();
    expect(lines.at(-1)!.stop).toBe("needs_person");
  });

  test("out of rounds while a job runs: the loop still follows it to the question", async () => {
    const prd = { stage: "prd", substate: "prd" };
    const { deps, printed } = setup([{ ...prd, now: [{ action: "prd", function: "prd-start" }], interview: ASKING }, { ...prd, now: [FOLLOW], interview: ASKING }, { ...prd, interview: QUESTION }]);
    expect(await main(["--delivery", "TRY-2", "--rounds", "1"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.map((l) => l.event)).toEqual(["start", "round", "wait", "improver", "end"]);
    expect(lines.at(-1)!.stop).toBe("needs_person");
    expect(printed.join("")).toContain(QUESTION.question);
  });

  test("the open question stops the loop with needs_person and prints it", async () => {
    const { deps, printed } = setup([{ stage: "prd", substate: "prd", interview: QUESTION }]);
    expect(await main(["--delivery", "TRY-2"], deps)).toBe(0);
    expect(summaryLines(deps.runsDir).at(-1)!.stop).toBe("needs_person");
    const text = printed.join("");
    expect(text).toContain(QUESTION.question);
    expect(text).toContain("2. Every company");
  });

  test("a job that does not end within --wait stops with job_running and no turn", async () => {
    const sleeps: number[] = [];
    const { deps } = setup([{ stage: "prd", substate: "prd", now: [FOLLOW], interview: ASKING }], 0.01, sleeps);
    expect(await main(["--delivery", "TRY-2", "--poll", "30", "--wait", "2"], deps)).toBe(0);
    const lines = summaryLines(deps.runsDir);
    expect(lines.find((l) => l.event === "wait")).toMatchObject({ polls: 4, moved: false });
    expect(lines.some((l) => l.event === "round")).toBe(false);
    expect(lines.at(-1)!.stop).toBe("job_running");
    expect(sleeps).toEqual([30_000, 30_000, 30_000]);
  });
});
