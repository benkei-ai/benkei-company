// The agent-try loop, without its adapters: argument parsing, tool mapping, redaction and the
// loop itself take their I/O (the model, the `benkei` runner, the transcript) as parameters, so
// the tests run with no network and no CLI. `run.ts` wires the real ones.

export const ROLES = ["pm", "techlead", "devops", "qa", "improver"] as const;
export type Role = (typeof ROLES)[number];

// ── Options ──────────────────────────────────────────────────────────────────────────────────

export interface Options {
  readonly role: Role;
  readonly model: string;
  readonly scenario: string;
  readonly company: string;
  readonly dryRun: boolean;
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxResultBytes: number;
  readonly toolsFile?: string;
}

export const USAGE = `Usage: bun tools/agent-try/run.ts --role <${ROLES.join("|")}> --model <grok|agent|claude-sonnet-5-5|...>
         --scenario <file> [--company <dir>] [--dry-run] [--max-turns N] [--max-tool-calls N]
         [--max-result-bytes N] [--tools-file <json>]

  --company         the company folder whose key \`benkei\` uses (default ~/empresas/context)
  --dry-run         no model call and no app call: prints the tools and the system prompt
  --tools-file      only with --dry-run: read the tool list from a file instead of \`benkei tools\`
  env AGENT_LLM_URL       OpenAI-compatible base URL (default http://127.0.0.1:4400/v1)
  env AGENT_LLM_KEY_FILE  file holding the endpoint key (never printed)`;

function positiveInt(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) throw new Error(`${flag} takes a whole number above 0`);
  return n;
}

export function parseArgs(argv: readonly string[], home: string): Options {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument \`${arg}\``);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    values.set(arg, value);
    i++;
  }
  const known = ["--role", "--model", "--scenario", "--company", "--max-turns", "--max-tool-calls", "--max-result-bytes", "--tools-file"];
  for (const flag of values.keys()) if (!known.includes(flag)) throw new Error(`unknown option ${flag}`);

  const role = values.get("--role");
  if (!role || !(ROLES as readonly string[]).includes(role)) throw new Error(`--role must be one of ${ROLES.join(", ")}`);
  const scenario = values.get("--scenario");
  if (!scenario) throw new Error("--scenario is required");
  const toolsFile = values.get("--tools-file");
  if (toolsFile && !dryRun) throw new Error("--tools-file is only for --dry-run: a live run takes its tools from the key");
  return {
    role: role as Role,
    model: values.get("--model") ?? "agent",
    scenario,
    company: values.get("--company") ?? `${home}/empresas/context`,
    dryRun,
    maxTurns: values.has("--max-turns") ? positiveInt("--max-turns", values.get("--max-turns")) : 20,
    maxToolCalls: values.has("--max-tool-calls") ? positiveInt("--max-tool-calls", values.get("--max-tool-calls")) : 40,
    maxResultBytes: values.has("--max-result-bytes") ? positiveInt("--max-result-bytes", values.get("--max-result-bytes")) : 8000,
    ...(toolsFile ? { toolsFile } : {}),
  };
}

// ── Scenarios ────────────────────────────────────────────────────────────────────────────────

export interface Scenario {
  readonly role?: Role;
  readonly title: string;
  readonly message: string;
  readonly passesWhen?: string;
}

/** A scenario is JSON `{ role?, title, message, passes_when? }` or markdown (all of it is the message). */
export function parseScenario(path: string, text: string): Scenario {
  if (!path.endsWith(".json")) {
    const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path;
    return { title, message: text.trim() };
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw.message !== "string" || !raw.message.trim()) throw new Error(`${path}: \`message\` is required`);
  if (raw.role !== undefined && !(ROLES as readonly unknown[]).includes(raw.role)) throw new Error(`${path}: unknown role`);
  return {
    ...(raw.role ? { role: raw.role as Role } : {}),
    title: typeof raw.title === "string" ? raw.title : path,
    message: raw.message,
    ...(typeof raw.passes_when === "string" ? { passesWhen: raw.passes_when } : {}),
  };
}

// ── Tools ────────────────────────────────────────────────────────────────────────────────────

export interface ToolDefinition {
  readonly type: "function";
  readonly function: { readonly name: string; readonly description?: string; readonly parameters?: unknown };
}

/** The output of `benkei tools --format openai`, checked: an array of function tools. */
export function parseTools(stdout: string): ToolDefinition[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error("`benkei tools --format openai` did not print a list");
  return parsed.map((tool, i) => {
    const name = (tool as ToolDefinition)?.function?.name;
    if ((tool as ToolDefinition)?.type !== "function" || typeof name !== "string" || !name) {
      throw new Error(`tool ${i} is not a function definition`);
    }
    return tool as ToolDefinition;
  });
}

export interface MappedCall {
  readonly app: string;
  readonly fn: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const FUNCTION = /^[a-z0-9][a-z0-9._-]*$/;

/** `<app>__<function>` → the app and the function, or null when the name does not have that shape. */
export function mapToolName(name: string): MappedCall | null {
  const at = name.indexOf("__");
  if (at < 1) return null;
  const app = name.slice(0, at);
  const fn = name.slice(at + 2);
  if (!SLUG.test(app) || !FUNCTION.test(fn)) return null;
  return { app, fn };
}

/** The argv for one tool call: argv only, no shell, never a raw `benkei call`. */
export function appCallArgv(call: MappedCall, args: Record<string, unknown>): string[] {
  return ["benkei", "harness", "call", call.fn, JSON.stringify(args), "--harness", call.app, "--json"];
}

export function truncate(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const head = new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/�+$/, "");
  return { text: `${head}\n[cut: ${bytes.length - maxBytes} more bytes]`, truncated: true };
}

// ── Redaction ────────────────────────────────────────────────────────────────────────────────

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bbk_[A-Za-z0-9_]{16,}/g, // Benkei keys
  /\bsk-[A-Za-z0-9_-]{8,}/g, // LiteLLM / OpenAI-style keys
  /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(BENKEI_KEY|[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|TOKEN))=\S+/g,
];
const SECRET_FIELDS = /^(authorization|api[_-]?key|x-api-key|secret|client_secret|password|access_token|refresh_token|benkei_key|master_key|masterkey)$/i;

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join("[redacted]");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_m, label?: string) =>
      typeof label === "string" && label ? (/^bearer$/i.test(label) ? `${label} [redacted]` : `${label}=[redacted]`) : "[redacted]",
    );
  }
  return out;
}

/** A deep copy with every secret string replaced and every secret-named field blanked. */
export function redact<T>(value: T, secrets: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, inner]) => [k, SECRET_FIELDS.test(k) ? "[redacted]" : walk(inner)]),
      );
    }
    return v;
  };
  return walk(value) as T;
}

// ── System prompt and dry run ────────────────────────────────────────────────────────────────

export function systemPrompt(rolePrompt: string, commonPrompt: string): string {
  return `${rolePrompt.trim()}\n\n${commonPrompt.trim()}\n`;
}

export function dryRunReport(input: {
  options: Options;
  scenario: Scenario;
  tools: readonly ToolDefinition[];
  system: string;
  endpoint: string;
}): string {
  const { options, scenario, tools, system, endpoint } = input;
  const lines = [
    `# Dry run: ${options.role} on "${scenario.title}"`,
    `model ${options.model} at ${endpoint}; company ${options.company}; max ${options.maxTurns} turns, ${options.maxToolCalls} tool calls`,
    "No model call and no app call were made.",
    "",
    `## Tools it would offer (${tools.length})`,
  ];
  if (tools.length === 0) lines.push("(none: this key may call no function of an app)");
  for (const tool of tools) {
    const mapped = mapToolName(tool.function.name);
    const how = mapped ? `benkei harness call ${mapped.fn} '<json>' --harness ${mapped.app} --json` : "not an <app>__<function> name: the loop would refuse it";
    const description = (tool.function.description ?? "").split("\n")[0]!.trim();
    lines.push(`- ${tool.function.name}: ${description}`, `    → ${how}`);
  }
  lines.push("", "## System prompt", "", system.trim(), "", "## First message", "", scenario.message.trim());
  if (scenario.passesWhen) lines.push("", "## Passes when", "", scenario.passesWhen.trim());
  return `${lines.join("\n")}\n`;
}

// ── The loop ─────────────────────────────────────────────────────────────────────────────────

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatAnswer {
  readonly message: ChatMessage;
  readonly usage?: Usage;
  /** From LiteLLM's `x-litellm-response-cost` header, when it sends one. */
  readonly cost?: number;
}

export type Chat = (messages: readonly ChatMessage[], tools: readonly ToolDefinition[]) => Promise<ChatAnswer>;

export interface RunOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type Runner = (argv: readonly string[], cwd: string) => Promise<RunOutput>;

export type Event = Record<string, unknown> & { readonly event: string };
export type Log = (event: Event) => void;

export type StopReason = "final" | "max_turns" | "max_tool_calls" | "model_error";

export interface LoopResult {
  readonly stop: StopReason;
  readonly turns: number;
  readonly toolCalls: number;
  readonly refused: number;
  readonly failed: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cost: number | null;
  readonly final: string | null;
}

export interface LoopInput {
  readonly tools: readonly ToolDefinition[];
  readonly system: string;
  readonly message: string;
  readonly company: string;
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxResultBytes: number;
  readonly chat: Chat;
  readonly run: Runner;
  readonly log: Log;
}

/** What the loop answers for a tool it must not run. */
export function refusal(name: string, why: "unknown" | "unmapped"): string {
  return why === "unknown"
    ? `REFUSED: \`${name}\` is not in your tool list. Only the tools you were given exist; nothing was run.`
    : `REFUSED: \`${name}\` is not an <app>__<function> tool, so this loop cannot run it; nothing was run.`;
}

function parseArguments(raw: string): Record<string, unknown> | string {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return "the arguments must be a JSON object";
  } catch {
    return "the arguments are not valid JSON";
  }
}

export async function runLoop(input: LoopInput): Promise<LoopResult> {
  const allowed = new Set(input.tools.map((t) => t.function.name));
  const messages: ChatMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: input.message },
  ];
  let turns = 0;
  let toolCalls = 0;
  let refused = 0;
  let failed = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cost: number | null = null;
  let final: string | null = null;
  let stop: StopReason = "max_turns";

  outer: while (turns < input.maxTurns) {
    turns++;
    let answer: ChatAnswer;
    try {
      answer = await input.chat(messages, input.tools);
    } catch (error) {
      input.log({ event: "model_error", turn: turns, error: String(error instanceof Error ? error.message : error) });
      stop = "model_error";
      break;
    }
    promptTokens += answer.usage?.prompt_tokens ?? 0;
    completionTokens += answer.usage?.completion_tokens ?? 0;
    if (typeof answer.cost === "number") cost = (cost ?? 0) + answer.cost;
    const calls = answer.message.tool_calls ?? [];
    input.log({
      event: "turn",
      turn: turns,
      content: answer.message.content,
      tool_calls: calls.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })),
      usage: answer.usage ?? null,
      cost: answer.cost ?? null,
    });
    messages.push({ role: "assistant", content: answer.message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
    if (calls.length === 0) {
      final = answer.message.content ?? "";
      stop = "final";
      break;
    }

    for (const call of calls) {
      const name = call.function.name;
      if (toolCalls >= input.maxToolCalls) {
        // Every tool call of the assistant message needs an answer before the next request.
        messages.push({ role: "tool", tool_call_id: call.id, content: "STOPPED: the run reached its tool-call budget." });
        stop = "max_tool_calls";
        continue;
      }
      toolCalls++;
      let result: string;
      let outcome: Record<string, unknown>;
      const mapped = mapToolName(name);
      const args = parseArguments(call.function.arguments);
      if (!allowed.has(name)) {
        refused++;
        result = refusal(name, "unknown");
        outcome = { refused: "not_in_tool_list" };
      } else if (!mapped) {
        refused++;
        result = refusal(name, "unmapped");
        outcome = { refused: "not_an_app_function" };
      } else if (typeof args === "string") {
        failed++;
        result = `ERROR: ${args}; nothing was run.`;
        outcome = { error: "bad_arguments" };
      } else {
        const argv = appCallArgv(mapped, args);
        const out = await input.run(argv, input.company);
        const text = out.stdout.trim() || out.stderr.trim() || `(exit ${out.code}, no output)`;
        const cut = truncate(out.code === 0 ? text : `ERROR (exit ${out.code}): ${text}`, input.maxResultBytes);
        if (out.code !== 0) failed++;
        result = cut.text;
        outcome = { argv, exit: out.code, bytes: text.length, truncated: cut.truncated };
      }
      input.log({ event: "tool", turn: turns, id: call.id, name, arguments: typeof args === "string" ? call.function.arguments : args, ...outcome, result });
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
    if (stop === "max_tool_calls") break outer;
  }

  const result: LoopResult = { stop, turns, toolCalls, refused, failed, promptTokens, completionTokens, cost, final };
  input.log({ event: "end", ...result });
  return result;
}
