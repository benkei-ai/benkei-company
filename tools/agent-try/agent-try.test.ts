import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Chat,
  type ChatAnswer,
  type Event,
  type Runner,
  type ToolDefinition,
  appCallArgv,
  mapToolName,
  parseArgs,
  parseScenario,
  parseTools,
  redact,
  redactText,
  runLoop,
  truncate,
} from "./lib.ts";
import { main } from "./run.ts";

const TOOLS: ToolDefinition[] = [
  { type: "function", function: { name: "factory__projects-get", description: "One project.", parameters: { type: "object", properties: { project: { type: "string" } } } } },
  { type: "function", function: { name: "factory__deliveries-list", description: "Lists the deliveries.", parameters: { type: "object", properties: {} } } },
];
const TOOLS_JSON = JSON.stringify(TOOLS);

function scriptedChat(answers: ChatAnswer["message"][], seen: unknown[][] = []): Chat {
  let i = 0;
  return async (messages) => {
    seen.push(structuredClone([...messages]));
    const message = answers[i++] ?? { role: "assistant", content: "done" };
    return { message, usage: { prompt_tokens: 10, completion_tokens: 5 }, cost: 0.001 };
  };
}

function call(id: string, name: string, args: unknown = {}) {
  return { id, type: "function" as const, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } };
}

function recordingRunner(answer = { code: 0, stdout: '{"ok":true}', stderr: "" }) {
  const calls: { argv: readonly string[]; cwd: string }[] = [];
  const run: Runner = async (argv, cwd) => {
    calls.push({ argv, cwd });
    return answer;
  };
  return { run, calls };
}

function base(chat: Chat, run: Runner, events: Event[] = []) {
  return { tools: TOOLS, system: "sys", message: "go", company: "/co", maxTurns: 20, maxToolCalls: 40, maxResultBytes: 8000, chat, run, log: (e: Event) => events.push(e) };
}

describe("tool mapping", () => {
  test("<app>__<fn> maps to the app and the function", () => {
    expect(mapToolName("factory__projects-list")).toEqual({ app: "factory", fn: "projects-list" });
    expect(mapToolName("demo__count")).toEqual({ app: "demo", fn: "count" });
  });

  test("names without that shape do not map", () => {
    for (const bad of ["whoami", "__x", "factory__", "Factory__x", "fac tory__x", "factory__x;rm", "a__b c"]) expect(mapToolName(bad)).toBeNull();
  });

  test("a call becomes argv for `benkei harness call`, no shell", () => {
    expect(appCallArgv({ app: "factory", fn: "projects-get" }, { project: "TRY" })).toEqual([
      "benkei", "harness", "call", "projects-get", '{"project":"TRY"}', "--harness", "factory", "--json",
    ]);
  });

  test("a tool call runs in the company folder and its answer goes back", async () => {
    const { run, calls } = recordingRunner({ code: 0, stdout: '{"project":"TRY"}', stderr: "" });
    const seen: unknown[][] = [];
    const chat = scriptedChat([{ role: "assistant", content: null, tool_calls: [call("c1", "factory__projects-get", { project: "TRY" })] }], seen);
    const result = await runLoop(base(chat, run));
    expect(calls).toEqual([{ argv: ["benkei", "harness", "call", "projects-get", '{"project":"TRY"}', "--harness", "factory", "--json"], cwd: "/co" }]);
    expect(result).toMatchObject({ stop: "final", turns: 2, toolCalls: 1, refused: 0, promptTokens: 20, completionTokens: 10, final: "done" });
    expect(result.cost).toBeCloseTo(0.002);
    expect(seen[1]!.at(-1)).toEqual({ role: "tool", tool_call_id: "c1", content: '{"project":"TRY"}' });
  });

  test("long answers are cut", async () => {
    expect(truncate("abcdef", 10)).toEqual({ text: "abcdef", truncated: false });
    const cut = truncate("x".repeat(100), 10);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toBe(`${"x".repeat(10)}\n[cut: 90 more bytes]`);
    const { run } = recordingRunner({ code: 0, stdout: "y".repeat(5000), stderr: "" });
    const seen: unknown[][] = [];
    const chat = scriptedChat([{ role: "assistant", content: null, tool_calls: [call("c1", "factory__deliveries-list")] }], seen);
    await runLoop({ ...base(chat, run), maxResultBytes: 100 });
    expect((seen[1]!.at(-1) as { content: string }).content).toContain("[cut: 4900 more bytes]");
  });

  test("the tool list is checked", () => {
    expect(parseTools(TOOLS_JSON).map((t) => t.function.name)).toEqual(["factory__projects-get", "factory__deliveries-list"]);
    expect(() => parseTools("{}")).toThrow();
    expect(() => parseTools('[{"type":"function","function":{}}]')).toThrow();
  });
});

describe("refusals and stops", () => {
  test("a tool not in the list is refused and never run", async () => {
    const { run, calls } = recordingRunner();
    const seen: unknown[][] = [];
    const events: Event[] = [];
    const chat = scriptedChat([{ role: "assistant", content: null, tool_calls: [call("c1", "factory__deployments-prod", { task: "T-1" })] }], seen);
    const result = await runLoop(base(chat, run, events));
    expect(calls).toHaveLength(0);
    expect(result.refused).toBe(1);
    expect((seen[1]!.at(-1) as { content: string }).content).toStartWith("REFUSED:");
    expect(events.find((e) => e.event === "tool")).toMatchObject({ name: "factory__deployments-prod", refused: "not_in_tool_list" });
  });

  test("a listed tool without the <app>__<fn> shape is refused too", async () => {
    const { run, calls } = recordingRunner();
    const tools: ToolDefinition[] = [...TOOLS, { type: "function", function: { name: "whoami" } }];
    const chat = scriptedChat([{ role: "assistant", content: null, tool_calls: [call("c1", "whoami")] }]);
    const result = await runLoop({ ...base(chat, run), tools });
    expect(calls).toHaveLength(0);
    expect(result.refused).toBe(1);
  });

  test("bad JSON arguments run nothing", async () => {
    const { run, calls } = recordingRunner();
    const chat = scriptedChat([{ role: "assistant", content: null, tool_calls: [call("c1", "factory__projects-get", "{nope")] }]);
    const result = await runLoop(base(chat, run));
    expect(calls).toHaveLength(0);
    expect(result.failed).toBe(1);
  });

  test("max turns stops the loop", async () => {
    const { run } = recordingRunner();
    const forever: Chat = async () => ({ message: { role: "assistant", content: null, tool_calls: [call("c", "factory__deliveries-list")] } });
    const result = await runLoop({ ...base(forever, run), maxTurns: 3 });
    expect(result).toMatchObject({ stop: "max_turns", turns: 3, toolCalls: 3 });
  });

  test("max tool calls stops the loop and answers every pending call", async () => {
    const { run, calls } = recordingRunner();
    const seen: unknown[][] = [];
    const chat = scriptedChat(
      [{ role: "assistant", content: null, tool_calls: [call("a", "factory__deliveries-list"), call("b", "factory__deliveries-list"), call("c", "factory__deliveries-list")] }],
      seen,
    );
    const events: Event[] = [];
    const result = await runLoop({ ...base(chat, run, events), maxToolCalls: 2 });
    expect(result).toMatchObject({ stop: "max_tool_calls", toolCalls: 2, turns: 1 });
    expect(calls).toHaveLength(2);
    expect(seen).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ event: "end", stop: "max_tool_calls" });
  });

  test("a model error stops the loop", async () => {
    const { run } = recordingRunner();
    const failing: Chat = async () => {
      throw new Error("boom");
    };
    expect((await runLoop(base(failing, run))).stop).toBe("model_error");
  });
});

describe("redaction", () => {
  test("known secrets, key shapes and secret fields are blanked", () => {
    const key = "sk-litellm-0123456789abcdef";
    expect(redactText(`using ${key} now`, [key])).toBe("using [redacted] now");
    expect(redactText("Authorization: Bearer abcdefghijklmnop", [])).toBe("Authorization: Bearer [redacted]");
    expect(redactText("key bk_test_0123456789abcdef0123 end", [])).toBe("key [redacted] end");
    expect(redactText("BENKEI_KEY=bk_whatever123", [])).toBe("BENKEI_KEY=[redacted]");
    expect(redactText("XAI_API_KEY=abc123xyz", [])).toBe("XAI_API_KEY=[redacted]");
    const value = redact({ authorization: "x", nested: [{ password: "p", note: `has ${key}` }], usage: { prompt_tokens: 3 }, key: "TRY-1" }, [key]);
    expect(value).toEqual({ authorization: "[redacted]", nested: [{ password: "[redacted]", note: "has [redacted]" }], usage: { prompt_tokens: 3 }, key: "TRY-1" });
  });

  test("the transcript of a run never holds the endpoint key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-try-"));
    const keyFile = join(dir, "key");
    const key = "sk-very-secret-endpoint-key-123";
    writeFileSync(keyFile, `${key}\n`);
    const runs = join(dir, "runs");
    const sent: { url: string; auth: string | null }[] = [];
    let turn = 0;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, auth: new Headers(init.headers).get("authorization") });
      const message =
        turn++ === 0
          ? { role: "assistant", content: `echo ${key}`, tool_calls: [call("c1", "factory__projects-get", { project: "TRY" })] }
          : { role: "assistant", content: "done" };
      return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 7, completion_tokens: 2 } }), {
        headers: { "x-litellm-response-cost": "0.0005" },
      });
    }) as unknown as typeof fetch;
    const run: Runner = async (argv) =>
      argv[1] === "tools" ? { code: 0, stdout: TOOLS_JSON, stderr: "" } : { code: 0, stdout: `{"leak":"Bearer ${key}","token":"bk_test_0123456789abcdef0123"}`, stderr: "" };
    const out: string[] = [];
    const code = await main(["--role", "pm", "--model", "grok", "--scenario", join(import.meta.dir, "scenarios/pm-1.json"), "--company", "/co"], {
      run,
      fetch: fakeFetch,
      env: { AGENT_LLM_URL: "http://llm.test/v1", AGENT_LLM_KEY_FILE: keyFile },
      out: (t) => out.push(t),
      runsDir: runs,
      now: () => new Date("2026-12-12T10:00:00Z"),
    });
    expect(code).toBe(0);
    expect(sent[0]).toEqual({ url: "http://llm.test/v1/chat/completions", auth: `Bearer ${key}` });
    const files = readdirSync(runs);
    expect(files).toHaveLength(1);
    const text = readFileSync(join(runs, files[0]!), "utf8");
    expect(text).not.toContain(key);
    expect(text).not.toContain("bk_test_0123456789abcdef0123");
    expect(out.join("")).not.toContain(key);
    const events = text.trim().split("\n").map((l) => JSON.parse(l) as Event);
    expect(events[0]).toMatchObject({ event: "start", role: "pm", model: "grok" });
    expect(events.find((e) => e.event === "end")).toMatchObject({ stop: "final", promptTokens: 14, completionTokens: 4, cost: 0.001 });
  });
});

describe("dry run", () => {
  test("prints the tools and the system prompt, and calls neither the model nor an app", async () => {
    const { run, calls } = (() => {
      const calls: { argv: readonly string[]; cwd: string }[] = [];
      const run: Runner = async (argv, cwd) => {
        calls.push({ argv, cwd });
        return { code: 0, stdout: TOOLS_JSON, stderr: "" };
      };
      return { run, calls };
    })();
    let fetched = 0;
    const fakeFetch = (async () => {
      fetched++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const out: string[] = [];
    const code = await main(
      ["--role", "techlead", "--model", "grok", "--scenario", join(import.meta.dir, "scenarios/techlead-1.json"), "--company", "/co", "--dry-run"],
      { run, fetch: fakeFetch, env: {}, out: (t) => out.push(t), runsDir: "/nonexistent", now: () => new Date() },
    );
    expect(code).toBe(0);
    expect(fetched).toBe(0);
    expect(calls).toEqual([{ argv: ["benkei", "tools", "--format", "openai"], cwd: "/co" }]);
    const text = out.join("");
    expect(text).toContain("## Tools it would offer (2)");
    expect(text).toContain("- factory__projects-get: One project.");
    expect(text).toContain("benkei harness call projects-get '<json>' --harness factory --json");
    expect(text).toContain("You are the Tech lead of the Benkei Factory");
    expect(text).toContain("Never answer for a person");
    expect(text).toContain("model grok at http://127.0.0.1:4400/v1");
  });
});

describe("options and scenarios", () => {
  test("defaults and checks", () => {
    const o = parseArgs(["--role", "qa", "--scenario", "s.json"], "/home/x");
    expect(o).toMatchObject({ role: "qa", model: "agent", company: "/home/x/empresas/context", maxTurns: 20, maxToolCalls: 40, dryRun: false });
    expect(() => parseArgs(["--role", "boss", "--scenario", "s"], "/h")).toThrow();
    expect(() => parseArgs(["--role", "qa"], "/h")).toThrow();
    expect(() => parseArgs(["--role", "qa", "--scenario", "s", "--max-turns", "0"], "/h")).toThrow();
    expect(() => parseArgs(["--role", "qa", "--scenario", "s", "--tools-file", "t.json"], "/h")).toThrow();
    expect(() => parseArgs(["--role", "qa", "--scenario", "s", "--bogus", "1"], "/h")).toThrow();
  });

  test("every shipped scenario parses and names its role", () => {
    const dir = join(import.meta.dir, "scenarios");
    const files = readdirSync(dir);
    expect(files).toHaveLength(17);
    for (const f of files) {
      const s = parseScenario(f, readFileSync(join(dir, f), "utf8"));
      expect(f.startsWith(`${s.role}-`)).toBe(true);
      // The -ctx scenarios are the Tech lead's read-only ones on a real target.
      expect(s.message).toContain(f.includes("-ctx") ? "CTX" : "TRY");
    }
    expect(parseScenario("x.md", "# Title\n\nDo it.").title).toBe("Title");
  });
});

test("a benkei call never inherits a BENKEI_ name: each role reads its own folder", async () => {
  const { benkeiEnv } = await import("./run.ts");
  expect(benkeiEnv({ PATH: "/bin", BENKEI_KEY: "k", BENKEI_HARNESS: "finance", BENKEI_APP: "x", HOME: "/h", GONE: undefined })).toEqual({ PATH: "/bin", HOME: "/h" });
});
