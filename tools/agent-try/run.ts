#!/usr/bin/env bun
// agent-try (plan 4.4): one Factory agent on a model, with only the tools its key gives it.
//
//   bun tools/agent-try/run.ts --role techlead --model grok --scenario tools/agent-try/scenarios/techlead-1.json --dry-run
//   bun tools/agent-try/run.ts --delivery TRY-2 --dry-run      (the five agents on one delivery: loop.ts)
//
// The tools come from `benkei tools --format openai`, run in the company folder (`--company`,
// default ~/empresas/context), so the key of that folder decides them; the loop adds none. Each
// tool call is `benkei harness call <fn> '<json>' --harness <harness> --json` in the same folder. The model is
// an OpenAI-compatible endpoint (LiteLLM): `AGENT_LLM_URL`, key in the file `AGENT_LLM_KEY_FILE`.
// A transcript goes to tools/agent-try/runs/ (git-ignored), with secrets redacted.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type Chat,
  type ChatAnswer,
  type Event,
  type Options,
  type Runner,
  type ToolDefinition,
  USAGE,
  dryRunReport,
  parseArgs,
  parseScenario,
  parseTools,
  redact,
  redactText,
  runLoop,
  systemPrompt,
} from "./lib.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const DEFAULT_URL = "http://127.0.0.1:4400/v1";

/** The environment of a `benkei` call: this process's, without any `BENKEI_*` name. Bun loads the `.env` of
 * the folder it starts in, so a loop started in ~/empresas/context carried that folder's key and harness
 * into every role's call (2026-12-17: the Tech lead ran with the main key and the finance tools). Each
 * role's `benkei` must read only its own folder's `.env`. */
export function benkeiEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith("BENKEI_")));
}

export const spawnRunner: Runner = async (argv, cwd) => {
  const child = Bun.spawn([...argv], { cwd, env: benkeiEnv(process.env), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
};

export function openAiChat(input: { url: string; key: string; model: string; fetch?: typeof fetch }): Chat {
  const doFetch = input.fetch ?? fetch;
  return async (messages, tools) => {
    const response = await doFetch(`${input.url.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${input.key}` },
      body: JSON.stringify({ model: input.model, messages, ...(tools.length ? { tools, tool_choice: "auto" } : {}) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`the model endpoint answered ${response.status}: ${redactText(text.slice(0, 500), [input.key])}`);
    const body = JSON.parse(text) as { choices?: { message?: ChatAnswer["message"] }[]; usage?: ChatAnswer["usage"] };
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error("the model endpoint answered without a message");
    const costHeader = response.headers.get("x-litellm-response-cost");
    const cost = costHeader !== null && costHeader !== "" && Number.isFinite(Number(costHeader)) ? Number(costHeader) : undefined;
    return { message, ...(body.usage ? { usage: body.usage } : {}), ...(cost !== undefined ? { cost } : {}) };
  };
}

/** The tools of the key: `benkei tools --format openai` in the company folder. */
export async function loadTools(options: Options, run: Runner): Promise<ToolDefinition[]> {
  if (options.toolsFile) return parseTools(readFileSync(options.toolsFile, "utf8"));
  const out = await run(["benkei", "tools", "--format", "openai"], options.company);
  if (out.code !== 0) throw new Error(`\`benkei tools\` failed in ${options.company} (exit ${out.code}): ${redactText(out.stderr.trim() || out.stdout.trim(), [])}`);
  return parseTools(out.stdout);
}

export function rolePrompt(role: string, promptsDir = join(HERE, "prompts")): string {
  return systemPrompt(readFileSync(join(promptsDir, `${role}.md`), "utf8"), readFileSync(join(promptsDir, "common.md"), "utf8"));
}

export interface MainDeps {
  readonly run: Runner;
  readonly fetch?: typeof fetch;
  readonly env: Record<string, string | undefined>;
  readonly out: (text: string) => void;
  readonly runsDir: string;
  readonly now: () => Date;
  /** The delivery mode's pause between polls of a running job (default a real timer). */
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function main(argv: readonly string[], deps: MainDeps): Promise<number> {
  // The delivery mode (plan-harness-day A.2) lives in loop.ts; imported lazily, as it imports this file.
  if (argv.includes("--delivery")) return (await import("./loop.ts")).mainDelivery(argv, deps);
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.out(`${USAGE}\n`);
    return 0;
  }
  const options = parseArgs(argv, homedir());
  const scenario = parseScenario(options.scenario, readFileSync(options.scenario, "utf8"));
  if (scenario.role && scenario.role !== options.role) throw new Error(`the scenario is for ${scenario.role}, not ${options.role}`);
  const system = rolePrompt(options.role);
  const endpoint = deps.env.AGENT_LLM_URL || DEFAULT_URL;
  const tools = await loadTools(options, deps.run);

  if (options.dryRun) {
    deps.out(dryRunReport({ options, scenario, tools, system, endpoint }));
    return 0;
  }

  const keyFile = deps.env.AGENT_LLM_KEY_FILE;
  if (!keyFile) throw new Error("AGENT_LLM_KEY_FILE is not set: it names the file with the endpoint key");
  const key = readFileSync(keyFile, "utf8").trim();
  if (!key) throw new Error("the key file named by AGENT_LLM_KEY_FILE is empty");
  const secrets = [key];

  mkdirSync(deps.runsDir, { recursive: true });
  const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
  const scenarioName = basename(options.scenario).replace(/\.(json|md)$/, "");
  const transcript = join(deps.runsDir, `${stamp}-${options.role}-${scenarioName}-${options.model.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
  const started = deps.now().getTime();
  const log = (event: Event) => {
    appendFileSync(transcript, `${JSON.stringify(redact({ at: deps.now().toISOString(), ...event }, secrets))}\n`);
  };
  log({ event: "start", role: options.role, model: options.model, endpoint, company: options.company, scenario: options.scenario, title: scenario.title, tools: tools.map((t) => t.function.name), max_turns: options.maxTurns, max_tool_calls: options.maxToolCalls, system, message: scenario.message });

  const result = await runLoop({
    tools,
    system,
    message: scenario.message,
    company: options.company,
    maxTurns: options.maxTurns,
    maxToolCalls: options.maxToolCalls,
    maxResultBytes: options.maxResultBytes,
    chat: openAiChat({ url: endpoint, key, model: options.model, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
    run: deps.run,
    log,
  });
  log({ event: "wall", ms: deps.now().getTime() - started });

  const cost = result.cost === null ? "unknown" : `$${result.cost.toFixed(4)}`;
  deps.out(
    redactText(
      [
        `stop: ${result.stop}; ${result.turns} turns, ${result.toolCalls} tool calls (${result.refused} refused, ${result.failed} failed)`,
        `tokens: ${result.promptTokens} in, ${result.completionTokens} out; cost ${cost}`,
        `transcript: ${transcript}`,
        ...(result.final ? ["", result.final] : []),
      ].join("\n"),
      secrets,
    ) + "\n",
  );
  return result.stop === "model_error" ? 1 : 0;
}

if (import.meta.main) {
  try {
    const code = await main(Bun.argv.slice(2), {
      run: spawnRunner,
      env: process.env,
      out: (text) => process.stdout.write(text),
      runsDir: resolve(HERE, "runs"),
      now: () => new Date(),
    });
    process.exit(code);
  } catch (error) {
    process.stderr.write(`agent-try: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    process.exit(2);
  }
}
