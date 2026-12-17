#!/usr/bin/env bun
// agent-try, delivery mode (plan-harness-day A.2): the five Factory agents on ONE delivery, in turn,
// until it needs a person or is done.
//
//   bun tools/agent-try/loop.ts --delivery TRY-2 --dry-run
//   AGENT_LLM_KEY_FILE=... bun tools/agent-try/loop.ts --delivery TRY-2 --rounds 1
//
// Each round reads the delivery's state (`deliveries-state`, `deliveries-next-step`, `deliveries-get`
// in --state-company), plans the turns from its substate (delivery.ts) and runs each one as run.ts
// does: that role's tools from its own company folder, its prompt, a generated first message. Every
// turn writes its transcript to runs/ as run.ts does; the loop adds one file with a line per round.
// While a job runs on the executor and only its follow-up can go, the loop spends no model turn: it
// calls the follow-up itself (`sessions-refresh`, `prd-refresh`) every --poll seconds, up to --wait
// minutes. An open PRD question stops it with needs_person and prints the question.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type DeliveryOptions,
  type DeliveryState,
  type LoopStop,
  type PlannedTurn,
  DELIVERY_USAGE,
  dryRunPlan,
  fingerprint,
  followUpCalls,
  improverTurn,
  parseDeliveryArgs,
  parseDeliveryState,
  planRound,
  projectOf,
  questionText,
  readsInterview,
  stopBefore,
  waitingOnJob,
} from "./delivery.ts";
import { type Event, type LoopResult, type Options, type Runner, redact, redactText, runLoop } from "./lib.ts";
import { type MainDeps, loadTools, openAiChat, rolePrompt, spawnRunner } from "./run.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const DEFAULT_URL = "http://127.0.0.1:4400/v1";

async function readCall(run: Runner, company: string, fn: string, args: Record<string, unknown>): Promise<string> {
  const out = await run(["benkei", "harness", "call", fn, JSON.stringify(args), "--harness", "factory", "--json"], company);
  if (out.code !== 0) throw new Error(`\`${fn}\` failed in ${company} (exit ${out.code}): ${redactText(out.stderr.trim() || out.stdout.trim(), [])}`);
  return out.stdout;
}

export async function readState(run: Runner, company: string, key: string): Promise<DeliveryState> {
  const args = { delivery: key };
  const [state, next, get] = [
    await readCall(run, company, "deliveries-state", args),
    await readCall(run, company, "deliveries-next-step", args),
    await readCall(run, company, "deliveries-get", args),
  ];
  const parsed = parseDeliveryState(key, state, next, get);
  // The PRD interview only while the PRD is written: its open question is a person's.
  if (!readsInterview(parsed.substate)) return parsed;
  return parseDeliveryState(key, state, next, get, await readCall(run, company, "prd-interview", args));
}

/**
 * While only a running job's follow-up can go, call it every `poll` seconds, up to `wait` minutes,
 * and re-read the state; no model turn. Returns the state that moved, or the last one if none did.
 */
export async function waitForJob(
  run: Runner,
  options: Pick<DeliveryOptions, "stateCompany" | "delivery" | "poll" | "wait">,
  start: DeliveryState,
  sleep: (ms: number) => Promise<void>,
  out: (text: string) => void,
): Promise<{ state: DeliveryState; polls: number; moved: boolean }> {
  const print = fingerprint(start);
  const tries = Math.max(1, Math.ceil((options.wait * 60) / options.poll));
  out(`wait: a job runs on ${start.delivery}; calling its follow-up every ${options.poll} s, at most ${options.wait} min (no model turn)\n`);
  let state = start;
  for (let i = 1; i <= tries; i++) {
    for (const call of followUpCalls(state)) await readCall(run, options.stateCompany, call.fn, call.args);
    state = await readState(run, options.stateCompany, options.delivery);
    if (fingerprint(state) !== print || !waitingOnJob(state)) {
      out(`wait: moved after ${i} poll${i === 1 ? "" : "s"}; ${state.delivery} at ${state.stage}/${state.substate}\n`);
      return { state, polls: i, moved: true };
    }
    if (i < tries) await sleep(options.poll * 1000);
  }
  return { state, polls: tries, moved: false };
}

interface TurnRecord {
  readonly role: string;
  readonly model: string;
  readonly stop: LoopResult["stop"];
  readonly toolCalls: number;
  readonly refused: number;
  readonly failed: number;
  readonly cost: number | null;
  readonly calls: readonly string[];
  readonly transcript: string;
  readonly final: string | null;
}

export async function mainDelivery(argv: readonly string[], deps: MainDeps): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.out(`${DELIVERY_USAGE}\n`);
    return 0;
  }
  const options: DeliveryOptions = parseDeliveryArgs(argv, homedir());
  let state = await readState(deps.run, options.stateCompany, options.delivery);

  if (options.dryRun) {
    deps.out(dryRunPlan(state, options));
    return 0;
  }
  if (!options.allowReal && projectOf(options.delivery) !== "TRY") {
    throw new Error(`${options.delivery} is not on project TRY: trial agents work on TRY only (decision 152); --allow-real lifts it`);
  }

  const keyFile = deps.env.AGENT_LLM_KEY_FILE;
  if (!keyFile) throw new Error("AGENT_LLM_KEY_FILE is not set: it names the file with the endpoint key");
  const key = readFileSync(keyFile, "utf8").trim();
  if (!key) throw new Error("the key file named by AGENT_LLM_KEY_FILE is empty");
  const secrets = [key];
  const endpoint = deps.env.AGENT_LLM_URL || DEFAULT_URL;

  mkdirSync(deps.runsDir, { recursive: true });
  const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
  const summaryFile = join(deps.runsDir, `${stamp}-delivery-${options.delivery}.jsonl`);
  const summary = (event: Event) => appendFileSync(summaryFile, `${JSON.stringify(redact({ at: deps.now().toISOString(), ...event }, secrets))}\n`);
  summary({ event: "start", delivery: options.delivery, rounds: options.rounds, budget: options.budget, models: options.models, endpoint, state });

  const toolsCache = new Map<string, Awaited<ReturnType<typeof loadTools>>>();
  const runTurn = async (round: number, turn: PlannedTurn): Promise<TurnRecord> => {
    let tools = toolsCache.get(turn.company);
    if (!tools) {
      tools = await loadTools({ company: turn.company } as Options, deps.run);
      toolsCache.set(turn.company, tools);
    }
    const system = rolePrompt(turn.role);
    const transcript = join(deps.runsDir, `${stamp}-delivery-${options.delivery}-r${round}-${turn.role}-${turn.model.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
    const calls: string[] = [];
    const log = (event: Event) => {
      if (event.event === "tool") calls.push(`${String(event.name)}${event.exit === 0 ? "" : event.exit === undefined ? " (refused)" : ` (exit ${String(event.exit)})`}`);
      appendFileSync(transcript, `${JSON.stringify(redact({ at: deps.now().toISOString(), ...event }, secrets))}\n`);
    };
    log({ event: "start", mode: "delivery", delivery: options.delivery, round, role: turn.role, model: turn.model, endpoint, company: turn.company, tools: tools.map((t) => t.function.name), system, message: turn.message });
    const result = await runLoop({
      tools,
      system,
      message: turn.message,
      company: turn.company,
      maxTurns: options.maxTurns,
      maxToolCalls: options.maxToolCalls,
      maxResultBytes: options.maxResultBytes,
      chat: openAiChat({ url: endpoint, key, model: turn.model, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      run: deps.run,
      log,
    });
    const record: TurnRecord = { role: turn.role, model: turn.model, stop: result.stop, toolCalls: result.toolCalls, refused: result.refused, failed: result.failed, cost: result.cost, calls, transcript, final: result.final };
    deps.out(redactText(`  ${turn.role} (${turn.model}): ${result.stop}, ${result.toolCalls} calls, ${result.cost === null ? "cost unknown" : `$${result.cost.toFixed(4)}`}\n    calls: ${calls.join(", ") || "none"}\n    ${(result.final ?? "").trim().replace(/\n+/g, "\n    ")}\n`, secrets));
    return record;
  };

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let stop: LoopStop = "rounds";
  let total = 0;
  for (let round = 1; round <= options.rounds; round++) {
    if (waitingOnJob(state)) {
      const from = fingerprint(state);
      const waited = await waitForJob(deps.run, options, state, sleep, deps.out);
      state = waited.state;
      summary({ event: "wait", round, from: JSON.parse(from), to: JSON.parse(fingerprint(state)), polls: waited.polls, moved: waited.moved });
      if (!waited.moved) {
        stop = "job_running";
        break;
      }
    }
    const before = stopBefore(state);
    if (before) {
      stop = before;
      break;
    }
    const turns = planRound(state, options);
    const startPrint = fingerprint(state);
    deps.out(`round ${round}: ${state.delivery} at ${state.stage}/${state.substate}, units ${state.units.done}/${state.units.total}; turns: ${turns.map((t) => t.role).join(", ")}\n`);
    const records: TurnRecord[] = [];
    let roundCost = 0;
    let roundStop: LoopStop | null = null;
    for (const turn of turns) {
      const record = await runTurn(round, turn);
      records.push(record);
      roundCost += record.cost ?? 0;
      state = await readState(deps.run, options.stateCompany, options.delivery);
      if (record.stop === "model_error") roundStop = "model_error";
      else if (roundCost >= options.budget) roundStop = "budget";
      else roundStop = stopBefore(state) === "needs_person" || stopBefore(state) === "done" ? stopBefore(state) : null;
      if (roundStop) break;
    }
    total += roundCost;
    const moved = fingerprint(state) !== startPrint;
    // A turn that started a job leaves only its follow-up: the next round waits for it, no turn.
    if (!roundStop && !moved && !waitingOnJob(state)) roundStop = "no_movement";
    summary({
      event: "round",
      round,
      from: JSON.parse(startPrint),
      to: { stage: state.stage, substate: state.substate, units: state.units, waiting: state.waiting.length, blocked: state.blocked },
      moved,
      cost: roundCost,
      unknownCost: records.some((r) => r.cost === null),
      turns: records.map(({ final: _f, ...r }) => r),
      stop: roundStop,
    });
    if (roundStop) {
      stop = roundStop;
      break;
    }
  }

  // Out of rounds while a job runs: follow it to its end, so an open question still reaches the person.
  if (stop === "rounds" && waitingOnJob(state)) {
    const from = fingerprint(state);
    const waited = await waitForJob(deps.run, options, state, sleep, deps.out);
    state = waited.state;
    summary({ event: "wait", round: options.rounds + 1, from: JSON.parse(from), to: JSON.parse(fingerprint(state)), polls: waited.polls, moved: waited.moved });
    const after = stopBefore(state);
    stop = !waited.moved ? "job_running" : after === "needs_person" || after === "done" ? after : "rounds";
  }

  // One improver pass at the end, unless the money or the model is what stopped the loop.
  if (stop !== "budget" && stop !== "model_error") {
    deps.out("end: improver pass\n");
    const record = await runTurn(0, improverTurn(state, options));
    total += record.cost ?? 0;
    summary({ event: "improver", turn: (({ final: _f, ...r }) => r)(record) });
  }
  summary({ event: "end", stop, cost: total, state });
  const question = stop === "needs_person" ? questionText(state) : null;
  if (question) deps.out(question);
  deps.out(`stop: ${stop}; ${state.delivery} at ${state.stage}/${state.substate}; total $${total.toFixed(4)}\nsummary: ${summaryFile}\n`);
  return stop === "model_error" ? 1 : 0;
}

if (import.meta.main) {
  try {
    const code = await mainDelivery(Bun.argv.slice(2), {
      run: spawnRunner,
      env: process.env,
      out: (text) => process.stdout.write(text),
      runsDir: resolve(HERE, "runs"),
      now: () => new Date(),
    });
    process.exit(code);
  } catch (error) {
    process.stderr.write(`agent-try loop: ${error instanceof Error ? error.message : String(error)}\n\n${DELIVERY_USAGE}\n`);
    process.exit(2);
  }
}
