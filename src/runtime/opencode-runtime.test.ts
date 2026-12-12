import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  judgeSchema,
  type AgentConfig,
  type RuntimeEvent,
} from "../contracts.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import { ProcessSupervisor, type ProcessSpec } from "./process-supervisor.js";

const agent = {
  harness: "opencode",
  model: "anthropic/fixture",
  systemPrompt: "Use the evidence.",
  settings: { maxTurns: 2 },
  connections: [],
  tools: [],
};
const sessionID = "fixture";
const start = (messageID: string) => ({
  type: "step_start",
  part: { messageID },
});
const finish = (messageID: string, reason = "stop") => ({
  type: "step_finish",
  part: {
    id: "step-" + messageID,
    messageID,
    reason,
    tokens: {
      input: 10,
      output: 3,
      reasoning: 0,
      cache: { read: 9, write: 7 },
    },
    cost: 0.1,
  },
});
const text = (messageID: string, value: string) => ({
  type: "text",
  part: { messageID, text: value },
});
const tool = (id: string) => ({
  type: "tool_use",
  part: {
    id,
    type: "tool",
    tool: "fixture_lookup",
    state: { status: "completed" },
  },
});

afterEach(() => vi.restoreAllMocks());

async function fixture(
  lines: object[],
  options: {
    timedOut?: boolean;
    harness?: "opencode" | "claude";
    inspect?: (command: ProcessSpec) => Promise<void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-opencode-"));
  vi.spyOn(ProcessSupervisor.prototype, "recover").mockResolvedValue({
    recovered: 0,
  });
  vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
    async (spec) => {
      if (spec.args[0] === "--version") return supportedVersion;
      await options.inspect?.(spec);
      for (const line of lines)
        spec.onLine?.(JSON.stringify({ sessionID, ...line }), () => {});
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: options.timedOut ?? false,
        interrupted: false,
        outputLimited: false,
      };
    },
  );
  const runtime = createRuntime({ stateDirectory: directory });
  onTestFinished(async () => {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  const events: RuntimeEvent[] = [];
  const common = {
    artifactDirectory: directory,
    timeoutMs: 10000,
    signal: new AbortController().signal,
    onEvent: (event: RuntimeEvent) => events.push(event),
  };
  return {
    runtime,
    events,
    common,
    judge: () =>
      runtime.judge({
        ...common,
        configuration: judgeSchema.parse({
          enabled: true,
          agent,
          instructions: "Judge.",
        }),
        question: { id: "question", text: "Answer.", tags: [] },
        expected: 42,
        answer: 42,
      }),
    execute: (systemPrompt = agent.systemPrompt) =>
      runtime.execute({
        ...common,
        target: {
          kind: "managed",
          agent: {
            ...agent,
            harness: options.harness ?? agent.harness,
            systemPrompt,
          },
        },
        runId: "run",
        attemptId: "attempt",
        repetition: 1,
        maxOutputBytes: 1_000_000,
        question: { id: "question", text: "Answer.", tags: [] },
        checkpoint: async () => {},
      }),
  };
}

const fragments = ["synthetic-redaction-", "marker"];
const splitText = fragments.map((part) => text("1", part));
const claudeText = (...parts: string[]) => ({
  type: "assistant",
  message: { id: "1", content: parts.map((text) => ({ type: "text", text })) },
});

function protectMarker() {
  vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
    env: {},
    mcp: [],
    secrets: [fragments.join("")],
  });
}

it.each([
  ["opencode", splitText],
  ["claude", [claudeText(...fragments)]],
  ["claude", fragments.map((part) => claudeText(part))],
] as const)(
  "redacts assembled %s text in results and events",
  async (harness, lines) => {
    protectMarker();
    const f = await fixture([...lines], {
      harness,
      inspect: async (spec) => {
        await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
      },
    });
    await expect(f.execute()).resolves.toMatchObject({
      answer: 42,
      text: "[REDACTED]",
    });
    expect(JSON.stringify(f.events)).not.toContain(fragments.join(""));
  },
);

it.each([
  ["answer_missing", []],
  ["target_failure", [tool("a"), tool("b"), tool("c")]],
  ["target_failure", [{ type: "error", message: "Fixture failed." }]],
  [
    "output_limit",
    [
      {
        type: "tool_use",
        part: {
          ...tool("a").part,
          state: {
            status: "completed",
            metadata: { metadata: { truncated: true } },
          },
        },
      },
    ],
  ],
] as const)("redacts assembled text on %s", async (code, tail) => {
  protectMarker();
  const f = await fixture([...splitText, ...tail]);
  await expect(f.execute()).rejects.toMatchObject({
    code,
    evidence: { text: "[REDACTED]" },
  });
});

it.each([false, true])(
  "redacts JSON escapes in saved partial judge transcripts (timeout %s)",
  async (timedOut) => {
    protectMarker();
    const result = {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      usage: { input_tokens: 12, output_tokens: 3 },
      total_cost_usd: 0.4,
    };
    const f = await fixture([result], {
      timedOut,
      inspect: async (spec) => {
        const line = JSON.stringify(
          claudeText("Incomplete synthetic-redaction-marker"),
        );
        spec.onLine?.(line.replace("marker", "\\u006darker"), () => {});
      },
    });
    await expect(
      f.runtime.judge({
        ...f.common,
        configuration: {
          enabled: true,
          agent: { ...agent, harness: "claude" },
          instructions: "Judge.",
        },
        question: { id: "question", text: "Answer.", tags: [] },
        expected: 42,
        answer: 42,
      }),
    ).rejects.toMatchObject({
      code: timedOut ? "timeout" : "target_failure",
      executionFailure: {
        usage: { inputTokens: 12, outputTokens: 3, costUsd: 0.4 },
      },
      evidence: {
        text: "Incomplete [REDACTED]",
        transcript: [claudeText("Incomplete [REDACTED]"), result],
      },
    });
  },
);

it.each([
  ['{"verdict":true,"explanation":"synthetic-redaction-', 'marker"}'],
  ['{"verdict":true,"explanation":"synthetic-redaction-marker"}'],
  ['{"verdict":true,"explanation":"synthetic-redaction-\\u006darker"}'],
])(
  "rejects a protected verdict even when redaction leaves valid JSON (%#)",
  async (...parts) => {
    protectMarker();
    const f = await fixture(parts.map((part) => text("1", part)));
    await expect(f.judge()).rejects.toMatchObject({
      code: "invalid_judge_response",
      evidence: { text: expect.stringContaining("[REDACTED]") },
    });
  },
);

function continued(prefix: string, suffix: string, between: object[] = []) {
  return [
    start("1"),
    text("1", prefix),
    finish("1", "length"),
    ...between,
    start("2"),
    text("2", suffix),
    finish("2"),
  ];
}

it("joins native length continuations but accepts a complete replacement verdict", async () => {
  const prefix = '{"verdict":true,"explanation":"accepted';
  const f = await fixture(continued(prefix, ' answer"}'));
  await expect(f.judge()).resolves.toMatchObject({
    verdict: true,
    explanation: "accepted answer",
    usage: { inputTokens: 52, outputTokens: 6 },
  });
  const replacement = await fixture(continued(prefix, '{"verdict":false}'));
  await expect(replacement.judge()).resolves.toMatchObject({ verdict: false });
});

it("keeps consecutive length continuations in a research decision", async () => {
  const f = await fixture(
    continued('{"message":"Done', '":"stop"}', [
      start("middle"),
      text("middle", '.","control'),
      finish("middle", "length"),
    ]),
  );
  await expect(
    f.runtime.researcher({
      ...f.common,
      sessionId: "research",
      configuration: agent,
      message: "Research.",
      readEvidence: async () => ({}),
    }),
  ).resolves.toMatchObject({ message: "Done.", control: "stop" });
});

it.each([[tool("a")], [start("unrelated"), finish("unrelated")]])(
  "does not join a continuation across other activity (%#)",
  async (...between) => {
    const f = await fixture(continued('{"verdict":', "true}", between));
    await expect(f.judge()).rejects.toMatchObject({
      code: "invalid_judge_response",
      evidence: { text: "true}" },
    });
  },
);

it("does not continue a step containing a tool even if it ends at the token limit", async () => {
  const f = await fixture([
    start("1"),
    text("1", '{"verdict":'),
    tool("a"),
    finish("1", "length"),
    start("2"),
    text("2", "true}"),
    finish("2"),
  ]);
  await expect(f.judge()).rejects.toMatchObject({
    code: "invalid_judge_response",
  });
});

it.each([
  ["synthetic-redaction-", "marker"],
  ["synthetic-redaction-marker", ""],
])(
  "rejects and redacts a protected continued verdict (%#)",
  async (prefix, suffix) => {
    protectMarker();
    const f = await fixture(
      continued('{"verdict":true,"explanation":"' + prefix, suffix + '"}'),
    );
    await expect(f.judge()).rejects.toMatchObject({
      code: "invalid_judge_response",
      message: expect.stringContaining("protected credential"),
      evidence: { text: '{"verdict":true,"explanation":"[REDACTED]"}' },
    });
  },
);

it("keeps a full-size literal OpenCode prompt in a private instructions file", async () => {
  const prompt =
    '  \t"{env:FIXTURE}" {file:./fixture}\\' + "界".repeat(99_950) + "\r\n  ";
  const f = await fixture([text("1", "Done.")], {
    inspect: async (spec) => {
      const config = spec.env!.OPENCODE_CONFIG_CONTENT!;
      expect(Buffer.byteLength(config)).toBeLessThan(10_000);
      expect(JSON.parse(config).agents.evaluation.system).toBeUndefined();
      const instructions = await readFile(spec.env!.OPENCODE_CONFIG!, "utf8");
      expect(instructions).not.toMatch(/\{(?:file|env):/);
      expect(JSON.parse(instructions)).toEqual({
        agents: { evaluation: { system: prompt } },
      });
      await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
    },
  });
  await expect(f.execute(prompt)).resolves.toMatchObject({ answer: 42 });
});

it("validates provider-specific request settings during resolution without disabling local models", async () => {
  const f = await fixture([]);
  const local = { ...agent, model: "opencode/fixture" };
  await expect(f.runtime.resolveAgent(local)).resolves.toMatchObject({
    model: local.model,
  });
  const unsupported: AgentConfig["settings"][] = [
    { temperature: 0 },
    { maxOutputTokens: 37 },
  ];
  for (const settings of unsupported)
    await expect(
      f.runtime.resolveAgent({ ...local, settings }),
    ).rejects.toMatchObject({
      code: "configuration_error",
      message: expect.stringContaining("request settings are not supported"),
    });
});

it("parses the final multipart research message and keeps earlier commentary in the transcript", async () => {
  const lines = [
    start("1"),
    text("1", "Checking evidence."),
    tool("a"),
    finish("1"),
    // Replayed start and finish events must leave the original step settled.
    start("1"),
    finish("1"),
    start("2"),
    text("2", '{"message":"Done.'),
    text("2", '","control":"stop"}'),
    finish("2"),
  ];
  const f = await fixture(lines);
  const turn = await f.runtime.researcher({
    ...f.common,
    sessionId: "research",
    configuration: agent,
    message: "Research.",
    readEvidence: async () => ({}),
  });
  expect(turn).toMatchObject({
    message: "Done.",
    control: "stop",
    usage: { inputTokens: 52, outputTokens: 6, costUsd: 0.2 },
  });
  expect(turn.transcript).toMatchObject(lines);
});

it("keeps completed step evidence without claiming complete usage when a later step times out", async () => {
  const f = await fixture(
    [start("1"), finish("1"), start("2"), text("2", "Working."), finish("1")],
    { timedOut: true },
  );
  await expect(f.execute()).rejects.toMatchObject({
    code: "timeout",
    executionFailure: { usage: undefined },
  });
  expect(f.events.some((event) => event.type === "usage")).toBe(true);
});

it("records the tool completion that exceeds the limit and keeps the measured usage and transcript", async () => {
  const lines = [
    start("1"),
    finish("1"),
    text("1", "Checking."),
    tool("a"),
    tool("b"),
    tool("c"),
  ];
  const f = await fixture(lines);
  await expect(f.execute()).rejects.toMatchObject({
    code: "target_failure",
    executionFailure: { usage: { inputTokens: 26, outputTokens: 3 } },
    evidence: { text: "Checking.", transcript: lines },
  });
  expect(
    f.events.filter((event) => event.type === "tool.completed"),
  ).toHaveLength(3);
});

it.each([
  { id: "part", name: "fixture_lookup" },
  { id: undefined, name: "opencode_read_mcp_resource" },
])(
  "charges repeated $name completions once and retains all packets",
  async ({ id, name }) => {
    const repeated = {
      type: "tool_use",
      part: {
        ...tool("a").part,
        id,
        callID: "call",
        messageID: "one",
        tool: name,
      },
    };
    const submission = {
      type: "tool_use",
      part: { ...tool("b").part, tool: "answer_submit_answer" },
    };
    const f = await fixture([repeated, repeated, repeated, submission], {
      inspect: async (spec) => {
        await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
      },
    });
    await expect(f.execute()).resolves.toMatchObject({ answer: 42 });
    expect(
      f.events.filter((event) => event.type === "tool.completed"),
    ).toHaveLength(4);
  },
);

it("charges reused OpenCode tool IDs in separate messages", async () => {
  const f = await fixture(
    ["one", "two", "three"].map((messageID) => ({
      type: "tool_use",
      part: { ...tool("a").part, messageID },
    })),
  );
  await expect(f.execute()).rejects.toMatchObject({
    code: "target_failure",
    message: expect.stringMatching(/tool call limit/),
  });
});

it("preserves a recorded answer on a duplicate immutable receipt at the limit", async () => {
  const lines = [
    tool("a"),
    {
      type: "tool_use",
      part: {
        tool: "answer_submit_answer",
        state: { status: "completed", output: "Answer recorded." },
      },
    },
    {
      type: "tool_use",
      part: {
        tool: "answer_submit_answer",
        state: {
          status: "error",
          error:
            "An answer is already recorded and cannot be changed. End this attempt without submitting again.",
        },
      },
    },
  ];
  const f = await fixture(lines, {
    inspect: async (spec) => {
      await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
    },
  });
  await expect(f.execute()).resolves.toMatchObject({ answer: 42 });
  expect(
    f.events.filter((event) => event.type === "tool.completed"),
  ).toHaveLength(3);
});

it.each(["1", "2"])(
  "checks duplicate OpenCode step identity for message %s",
  async (messageID) => {
    const repeated = finish(messageID);
    repeated.part.id = finish("1").part.id;
    const f = await fixture(
      [start("1"), finish("1"), start(messageID), repeated],
      {
        async inspect(spec) {
          await writeFile(join(spec.cwd, "answer.json"), '{"answer":42}');
        },
      },
    );
    const output = await f.execute();
    expect(output.answer).toBe(42);
    expect(f.events.filter((event) => event.type === "usage")).toHaveLength(2);
    if (messageID === "1")
      expect(output.usage).toMatchObject({
        inputTokens: 26,
        outputTokens: 3,
        costUsd: 0.1,
      });
    else expect(output.usage).toBeUndefined();
  },
);

it("accepts a restarted verdict split across two messages after a length stop", async () => {
  const f = await fixture(
    continued('{"verdict":true,"explanation":"abandoned', "false}", [
      start("replacement"),
      text("replacement", '{"verdict":'),
      finish("replacement", "length"),
    ]),
  );
  await expect(f.judge()).resolves.toMatchObject({
    verdict: false,
    usage: { inputTokens: 78, outputTokens: 9 },
  });
});

it("accepts a restarted research decision split across length stops", async () => {
  const f = await fixture(
    continued('{"message":"abandoned', '"stop"}', [
      start("replacement"),
      text("replacement", '{"message":"Final","control":'),
      finish("replacement", "length"),
    ]),
  );
  await expect(
    f.runtime.researcher({
      ...f.common,
      sessionId: "research",
      configuration: agent,
      message: "Research.",
      readEvidence: async () => ({}),
    }),
  ).resolves.toMatchObject({ message: "Final", control: "stop" });
});
