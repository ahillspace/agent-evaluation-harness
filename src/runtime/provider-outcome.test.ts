import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import { createRuntime } from "./index.js";
import type { ProcessSpec } from "./process-supervisor.js";

const run = vi.hoisted(() => vi.fn<(spec: ProcessSpec) => Promise<unknown>>());
vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {},
    supervisor: {
      recover: async () => ({ recovered: 0 }),
      run,
      close: async () => {},
    },
  }),
}));

async function execute(
  events: unknown[],
  exitCode = 1,
  {
    timeoutMs = 2000,
    harness = "codex",
    judge = false,
  }: { timeoutMs?: number; harness?: string; judge?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-outcome-"));
  const runtime = createRuntime({ stateDirectory: directory });
  try {
    run.mockImplementation(async (spec) => {
      if (spec.args.includes("--bundled"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({ models: [{ slug: fixtureAgent.model }] }),
        };
      if (spec.args.includes("--version")) return supportedVersion;
      for (const event of events)
        spec.onLine?.(
          typeof event === "string" ? event : JSON.stringify(event),
          () => {},
        );
      if (!events.length) {
        if (!spec.signal?.aborted)
          await new Promise<void>((resolve) =>
            spec.signal!.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
        return { interrupted: true };
      }
      await writeFile(
        join(spec.cwd, "answer.json"),
        JSON.stringify({ answer: 42 }),
      );
      return { exitCode, stderr: "" };
    });
    const agent = {
      ...fixtureAgent,
      harness,
      model: harness === "opencode" ? "anthropic/test" : fixtureAgent.model,
    };
    if (judge)
      return await runtime.judge({
        configuration: { enabled: true, agent, instructions: "Judge." },
        question: { id: "q", text: "Question", tags: [] },
        expected: 42,
        answer: 42,
        artifactDirectory: directory,
        timeoutMs,
        signal: new AbortController().signal,
      });
    return await runtime.execute({
      target: { kind: "managed", agent },
      question: { id: "q", text: "Question", tags: [] },
      runId: "run",
      attemptId: "attempt",
      artifactDirectory: directory,
      repetition: 1,
      timeoutMs,
      maxOutputBytes: 100000,
      signal: new AbortController().signal,
      onEvent() {},
      async checkpoint() {},
    });
  } finally {
    run.mockReset();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it("keeps recovered Codex diagnostics without discarding a completed answer", async () => {
  const events = [
    { type: "error", message: "Reconnecting" },
    {
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        tool: "submit_answer",
        status: "completed",
      },
    },
    { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 1 } },
  ];
  await expect(execute(events, 0)).resolves.toMatchObject({
    answer: 42,
    transcript: events,
  });
  await expect(execute(events, 1)).rejects.toMatchObject({
    code: "target_failure",
  });
  await expect(
    execute([{ type: "turn.failed", error: { message: "Failed" } }], 0),
  ).rejects.toMatchObject({ code: "target_failure" });
});

it("takes one terminal failure envelope, with permanent authentication errors winning conflicts", async () => {
  for (const code of [undefined, "model_capacity"]) {
    await expect(
      execute([
        {
          type: "error",
          code: "model_capacity",
          message: "Busy",
          retryAfterMs: 500,
        },
        {
          type: "turn.failed",
          error: { statusCode: 401, code, message: "Rejected" },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "authentication", transient: false },
      evidence: { statusCode: 401, providerCode: code ?? null },
    });
  }
});

it("retains the provider's structured retry delay", async () => {
  await expect(
    execute([
      {
        type: "turn.failed",
        error: { statusCode: 429, retryAfterMs: 120000, message: "Wait" },
      },
    ]),
  ).rejects.toMatchObject({
    executionFailure: { category: "rate-limit", retryAfterMs: 120000 },
  });
});

it("reports a target deadline as a timeout even when process cleanup returns interruption", async () => {
  await expect(execute([], 1, { timeoutMs: 500 })).rejects.toMatchObject({
    code: "timeout",
    executionFailure: { category: "timeout", transient: false },
  });
});

it("uses both levels of a single error for authentication and retry delays", async () => {
  for (const [statusCode, nested] of [
    [401, 429],
    [503, 403],
  ] as const) {
    await expect(
      execute([
        {
          type: "turn.failed",
          error: {
            code: "model_capacity",
            statusCode,
            data: { statusCode: nested },
          },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "authentication", transient: false },
    });
  }
  for (const [outer, inner] of [
    [120000, 400],
    [500, 120000],
    [120000, "unknown"],
  ]) {
    await expect(
      execute([
        {
          type: "turn.failed",
          error: {
            code: "model_capacity",
            retryAfterMs: outer,
            data: { retryAfterMs: inner },
          },
        },
      ]),
    ).rejects.toMatchObject({
      executionFailure: { category: "provider-capacity", retryAfterMs: 120000 },
    });
  }
});

it("does not interpret an array as a trusted Codex capacity code", async () => {
  await expect(
    execute([
      {
        type: "turn.failed",
        error: { code: ["model_capacity"], message: "Failed" },
      },
    ]),
  ).rejects.toMatchObject({
    executionFailure: { transient: false },
    evidence: { admissionRejected: false },
  });
});

const yes = JSON.stringify('{"verdict":true}');
const no = JSON.stringify('{"verdict":false}');
const claudeReply = {
  type: "assistant",
  message: { id: "m", content: [{ type: "text", text: '{"verdict":true}' }] },
};
it.each([
  [
    "codex",
    `{"type":"item.completed","item":{"type":"agent_message","text":${no},"text":${yes}}}`,
  ],
  [
    "opencode",
    `{"type":"text","part":{"messageID":"m","text":${no},"text":${yes}}}`,
  ],
  [
    "claude",
    `{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":${no}}],"content":[{"type":"text","text":${yes}}]}}`,
  ],
  ["claude", '{"type":"result","is_error":true,"is_error":false}'],
])(
  "never selects a verdict from conflicting %s packets",
  async (harness, packet) => {
    const events = packet.includes("is_error")
      ? [claudeReply, packet]
      : [packet];
    await expect(
      execute(events, 0, { harness, judge: true }),
    ).rejects.toMatchObject({
      executionFailure: { transient: false },
      evidence: { transcript: events },
    });
  },
);

it.each([
  [
    "codex",
    '{"type":"turn.failed","error":{"statusCode":401,"statusCode":429}}',
  ],
  [
    "opencode",
    '{"type":"error","error":{"data":{"statusCode":401,"statusCode":429}}}',
  ],
  [
    "claude",
    '{"type":"result","is_error":true,"terminal_reason":"api_error","api_error_status":401,"api_error_status":429}',
  ],
])(
  "does not replay a %s failure with conflicting status codes",
  async (harness, packet) => {
    await expect(execute([packet], 1, { harness })).rejects.toMatchObject({
      executionFailure: { transient: false },
      evidence: { transcript: [packet] },
    });
    await expect(
      execute([packet.replace(/"\w+":401,/, "")], 1, { harness }),
    ).rejects.toMatchObject({
      executionFailure: { transient: true, category: "rate-limit" },
    });
  },
);

it.each([
  [
    "codex",
    '{"type":"turn.completed","usage":{"input_tokens":90,"input_tokens":10,"output_tokens":2}}',
  ],
  [
    "opencode",
    '{"type":"step_finish","part":{"id":"s","messageID":"m","tokens":{"input":90,"input":10,"output":2,"reasoning":0,"cache":{"read":0,"write":0}}}}',
  ],
])(
  "preserves a clean %s answer with unknown usage when only counters conflict",
  async (harness, packet) => {
    const output = await execute([packet], 0, { harness });
    expect(output).toMatchObject({ answer: 42, transcript: [packet] });
    expect(output.usage).toBeUndefined();
  },
);

const completedStep = {
  type: "step_finish",
  part: {
    id: "step",
    messageID: "first",
    tokens: {
      input: 10,
      output: 3,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    cost: 0.3,
  },
};
const turnUsage = { input_tokens: 10, output_tokens: 3 };
it.each([
  {
    harness: "opencode",
    completed: completedStep,
    packet:
      '{"type":"step_start","part":{"messageID":"second","messageID":"third"}}',
  },
  {
    harness: "opencode",
    completed: completedStep,
    packet: '{"type":"step_finish","type":"diagnostic"}',
  },
  {
    harness: "codex",
    completed: { type: "turn.completed", usage: turnUsage },
    packet: '{"type":"turn.completed","type":"diagnostic"}',
  },
  {
    harness: "claude",
    completed: { type: "result", usage: turnUsage },
    packet: '{"type":"result","type":"diagnostic"}',
  },
])(
  "withholds the $harness subtotal when $packet obscures a usage boundary",
  async ({ harness, completed, packet }) => {
    const events = [completed, packet];
    await expect(execute(events, 1, { harness })).rejects.toMatchObject({
      executionFailure: { transient: false, usage: undefined },
      evidence: { transcript: events },
    });
  },
);

it("keeps complete usage after an unrelated ambiguous diagnostic", async () => {
  await expect(
    execute(
      ['{"type":"diagnostic","message":"a","message":"b"}', completedStep],
      1,
      { harness: "opencode" },
    ),
  ).rejects.toMatchObject({
    executionFailure: {
      transient: false,
      usage: { inputTokens: 10, outputTokens: 3, costUsd: 0.3 },
    },
  });
});

it.each([
  [
    "codex",
    (text: string) => ({
      type: "item.completed",
      item: { type: "agent_message", text },
    }),
    { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } },
  ],
  [
    "claude",
    (text: string) => ({
      type: "assistant",
      message: { id: text, content: [{ type: "text", text }] },
    }),
    {
      type: "result",
      is_error: false,
      result: '{"verdict":false}',
      usage: { input_tokens: 12, output_tokens: 4 },
    },
  ],
  [
    "opencode",
    (text: string) => ({ type: "text", part: { messageID: "m", text } }),
    { type: "step_finish", part: { messageID: "m", reason: "stop" } },
  ],
] as const)(
  "rejects a damaged %s judge stream instead of reusing an earlier verdict",
  async (harness, reply, finish) => {
    const first = reply('{"verdict":true}');
    const last = reply('{"verdict":false}');
    const options = { harness, judge: true };
    await expect(execute([last, finish], 0, options)).resolves.toMatchObject({
      verdict: false,
    });
    for (const damaged of [JSON.stringify(last).slice(0, -1), null]) {
      await expect(
        execute([first, damaged, finish], 0, options),
      ).rejects.toMatchObject({
        code: "invalid_judge_response",
        executionFailure: { transient: false },
        evidence: { transcript: [first, finish] },
      });
    }
  },
);
