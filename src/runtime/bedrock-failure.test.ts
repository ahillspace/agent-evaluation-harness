import { gzipSync } from "node:zlib";
import { bedrockGateway } from "../../tests/fixtures/bedrock.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConnectionService } from "./connections.js";
import { McpProcessError } from "./mcp-session.js";
import { createRuntime } from "./index.js";
import { agentSchema } from "../contracts.js";
import { invokeBedrock } from "./bedrock.js";
import { createProcessSupervisor } from "./platform.js";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { createApplication } from "../application/application.js";

const call = vi.fn(async () => ({
  content: [{ type: "text", text: "Answer recorded." }],
}));
const close = vi.fn(async () => {});
const bridgeReady = vi.fn();
vi.mock("./mcp-session.js", async (load) => ({
  ...(await load<typeof import("./mcp-session.js")>()),
  McpSession: class {
    ready = Promise.resolve({ capabilities: { tools: {} } });
    close = close;
    async request(method: string) {
      if (method === "tools/list") {
        bridgeReady();
        return {
          tools: [{ name: "submit_answer", inputSchema: { type: "object" } }],
        };
      }
      if (method === "tools/call") return call();
      throw new Error("Unexpected MCP request");
    }
  },
}));

const usage = { inputTokens: 12, outputTokens: 2 };
const submit = {
  toolUse: {
    name: "answer_submit_answer",
    toolUseId: "a",
    input: { answer: "typed answer" },
  },
};
const message = (stopReason: string, ...content: unknown[]) =>
  Response.json({
    output: { message: { role: "assistant", content } },
    stopReason,
    usage,
  });
const agent = agentSchema.parse({
  harness: "bedrock",
  model: "example",
  connections: [
    {
      connectionId: "fixture",
      provider: "amazon-bedrock",
      settings: { region: "us-east-1" },
    },
  ],
});
const converse = bedrockGateway(agent);
let directory: string;
let runtime: ReturnType<typeof createRuntime>;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "aeh-bedrock-"));
  runtime = createRuntime({ stateDirectory: directory });
  vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
    env: { AWS_BEARER_TOKEN_BEDROCK: "fixture-private" },
    secrets: ["fixture-private", 'fixture"delimiter'],
    mcp: [],
  });
});
afterEach(async () => {
  await runtime.close();
  await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function execute(
  maxTurns = 3,
  signal = new AbortController().signal,
  admission?: { admissionSignal: AbortSignal; beforeAdmission(): void },
) {
  return runtime.execute({
    ...admission,
    target: { kind: "managed", agent: { ...agent, settings: { maxTurns } } },
    question: { id: "q", text: "Question", tags: [] },
    artifactDirectory: directory,
    repetition: 1,
    attemptId: "attempt",
    runId: "run",
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    signal,
    onEvent() {},
    async checkpoint() {},
  });
}

it("checks admission after Bedrock bridge startup before the first request", async () => {
  const admission = new AbortController();
  const rejected = new Error("Budget exhausted");
  await expect(
    execute(3, undefined, {
      admissionSignal: admission.signal,
      beforeAdmission() {
        if (bridgeReady.mock.calls.length) {
          admission.abort(rejected);
          throw rejected;
        }
      },
    }),
  ).rejects.toBe(rejected);
  expect(converse).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it.each(["max_tokens", "end_turn", "content_filtered"])(
  "rejects a %s response with tool calls before dispatch",
  async (reason) => {
    converse.mockResolvedValueOnce(message(reason, submit));
    await expect(execute()).rejects.toMatchObject({ code: "target_failure" });
    expect(call).not.toHaveBeenCalled();
  },
);
it("rejects extra tool calls before dispatch", async () => {
  converse
    .mockResolvedValueOnce(message("tool_use", submit))
    .mockResolvedValueOnce(message("tool_use", submit));
  await expect(execute(1)).rejects.toThrow("tool call limit");
  expect(call).toHaveBeenCalledTimes(1);
});
it("rejects an inconsistent tool batch before executing any of it", async () => {
  converse.mockResolvedValueOnce(
    message("tool_use", submit, { toolUse: null }),
  );
  await expect(execute()).rejects.toMatchObject({ code: "target_failure" });
  expect(call).not.toHaveBeenCalled();
});
it("rejects malformed assistant blocks before accepting an answer", async () => {
  const result = {
    toolResult: { toolUseId: "a", content: [{ text: "recorded" }] },
  };
  for (const blocks of [
    [{ ...submit, ...result }],
    [{ ...submit, text: "submit" }],
    [submit, result],
    [{ text: null }, submit],
    [submit, { text: 42 }],
    [{ text: ["answer"] }, submit],
    [submit, { reasoningContent: null }],
    [{ reasoningContent: { reasoningText: { text: null } } }, submit],
    [submit, { reasoningContent: { redactedContent: false } }],
    [submit, { unknownContent: "unexpected" }],
  ]) {
    converse.mockResolvedValueOnce(message("tool_use", ...blocks));
    await expect(execute()).rejects.toMatchObject({
      code: "evidence_failure",
      executionFailure: { usage },
    });
    expect(call).not.toHaveBeenCalled();
  }
});
it.each(["output_limit", "timeout"] as const)(
  "retains MCP %s errors",
  async (code) => {
    call.mockRejectedValueOnce(new McpProcessError(code));
    converse.mockResolvedValueOnce(message("tool_use", submit));
    await expect(execute()).rejects.toMatchObject({ code });
  },
);
it("rejects precision loss in a nested answer before dispatch and retains known usage", async () => {
  const raw = (await message("tool_use", submit).text()).replace(
    '"typed answer"',
    '[{"n":9007199254740993}]',
  );
  converse.mockResolvedValueOnce(new Response(raw));
  await expect(execute()).rejects.toMatchObject({
    code: "evidence_failure",
    executionFailure: { usage },
  });
  expect(call).not.toHaveBeenCalled();
});
it("rejects invalid UTF-8 even inside a syntactically valid answer", async () => {
  const bytes = Buffer.from(await message("tool_use", submit).arrayBuffer());
  bytes[bytes.indexOf("typed answer")] = 0xff;
  converse.mockResolvedValueOnce(new Response(bytes));
  await expect(execute()).rejects.toMatchObject({ code: "evidence_failure" });
  expect(call).not.toHaveBeenCalled();
});
it("rejects invalid provider JSON before redaction can repair it", async () => {
  const raw = (await message("tool_use", submit).text()).replace(
    "typed answer",
    'fixture"delimiter',
  );
  expect(() => JSON.parse(raw)).toThrow();
  converse.mockResolvedValueOnce(new Response(raw));
  await expect(execute()).rejects.toMatchObject({ code: "evidence_failure" });
  expect(call).not.toHaveBeenCalled();
});
it.each([202, 206, 421])(
  "rejects HTTP %i once before dispatching tools",
  async (status) => {
    converse.mockResolvedValueOnce(
      new Response(await message("tool_use", submit).text(), { status }),
    );
    const failure = await execute().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: expect.stringContaining(`HTTP ${status}`),
    });
    expect(failure).not.toHaveProperty("executionFailure.usage");
    expect(converse).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  },
);

it("requires complete compressed results and bounds their decoded size", async () => {
  const gzip = (bytes: Uint8Array<ArrayBuffer>) =>
    new Response(bytes, { headers: { "content-encoding": "gzip" } });
  const bytes = gzipSync(await message("tool_use", submit).text());
  converse.mockResolvedValueOnce(gzip(bytes.subarray(0, -8)));
  await expect(execute()).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  converse.mockResolvedValueOnce(gzip(gzipSync("x".repeat(4097))));
  await expect(execute()).rejects.toMatchObject({ code: "output_limit" });
  converse
    .mockResolvedValueOnce(gzip(bytes))
    .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
  await expect(execute()).rejects.toMatchObject({ code: "answer_missing" });
  expect(call).toHaveBeenCalledOnce();
});

it("retains separately reported usage on a malformed assistant envelope", async () => {
  for (const malformed of [
    { output: {} },
    { output: { message: { role: "user", content: [submit] } } },
    { output: { message: { role: "assistant", content: [null] } } },
    {
      output: { message: { role: "assistant", content: [submit] } },
      stopReason: undefined,
    },
  ]) {
    converse.mockResolvedValueOnce(
      Response.json({ usage, stopReason: "tool_use", ...malformed }),
    );
    await expect(execute()).rejects.toMatchObject({
      code: "evidence_failure",
      executionFailure: { usage },
      evidence: {
        transcript: expect.arrayContaining([
          { type: "usage", message: expect.any(String), data: usage },
        ]),
      },
    });
  }
  expect(call).not.toHaveBeenCalled();
});

it.each([
  { cacheReadInputTokens: 3 },
  { totalTokens: 500 },
  { cacheReadInputTokens: 13, totalTokens: 14 },
  { cacheWriteInputTokens: -1 },
])(
  "keeps contradictory usage unknown before tool dispatch (%j)",
  async (extra) => {
    converse.mockResolvedValueOnce(
      Response.json({
        output: { message: { role: "assistant", content: [submit] } },
        stopReason: "tool_use",
        usage: { ...usage, ...extra },
      }),
    );
    const failure = await execute().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "evidence_failure" });
    expect(failure).not.toHaveProperty("executionFailure.usage");
    expect(call).not.toHaveBeenCalled();
  },
);
it("leaves totals unknown after an unreadable first response or incomplete followup", async () => {
  for (const [response, code] of [
    [new Response("{"), "evidence_failure"],
    [new Response("x".repeat(4097)), "output_limit"],
    [
      Response.json({
        output: { message: { role: "assistant", content: [] } },
        stopReason: "end_turn",
      }),
      "evidence_failure",
    ],
  ] as const) {
    converse.mockResolvedValueOnce(response);
    const error = await execute().catch((error: unknown) => error);
    expect(error).toMatchObject({ code });
    expect(error).not.toHaveProperty("executionFailure.usage");
  }
  converse
    .mockResolvedValueOnce(message("tool_use", submit))
    .mockRejectedValueOnce(new Error("socket closed"));
  const error = await execute().catch((error: unknown) => error);
  expect(error).not.toHaveProperty("executionFailure.usage");
  expect(error).toMatchObject({
    evidence: {
      transcript: expect.arrayContaining([
        expect.objectContaining({ type: "usage", data: usage }),
      ]),
    },
  });
});
it.each([true, false])(
  "retains sanitized final text and call evidence on failure with cleanup failure %s",
  async (cleanupFailed) => {
    if (cleanupFailed) close.mockRejectedValueOnce(new Error("cleanup failed"));
    converse
      .mockResolvedValueOnce(message("tool_use", submit))
      .mockResolvedValueOnce(
        message("max_tokens", { text: "partial fixture-private" }),
      );
    const error = await execute().catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: cleanupFailed ? "cleanup_failed" : "target_failure",
      executionFailure: { usage: { inputTokens: 24, outputTokens: 4 } },
      evidence: {
        text: expect.stringContaining("partial"),
        transcript: expect.arrayContaining([
          expect.objectContaining({ type: "tool.completed" }),
        ]),
      },
    });
    expect(JSON.stringify(error)).not.toContain("fixture-private");
  },
);
it.each([false, true])(
  "preserves evidence on halt during bridge drain with cleanup failure %s",
  async (cleanupFailed) => {
    const halt = new AbortController();
    close.mockImplementationOnce(async () => {
      halt.abort();
      if (cleanupFailed) throw new Error("cleanup failed");
    });
    converse
      .mockResolvedValueOnce(message("tool_use", submit))
      .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
    await expect(execute(1, halt.signal)).rejects.toMatchObject({
      code: cleanupFailed ? "cleanup_failed" : "interrupted",
      executionFailure: { usage: { inputTokens: 24, outputTokens: 4 } },
      evidence: {
        text: "Done",
        transcript: expect.arrayContaining([
          expect.objectContaining({ type: "tool.completed" }),
        ]),
      },
    });
    expect(call).toHaveBeenCalledTimes(1);
  },
);
it("limits the cumulative reasoning history retained across model calls", async () => {
  const reasoning = {
    reasoningContent: {
      reasoningText: { text: "x".repeat(3000), signature: "fixture" },
    },
  };
  converse
    .mockResolvedValueOnce(message("tool_use", reasoning, submit))
    .mockResolvedValueOnce(message("tool_use", reasoning, submit));
  await expect(execute()).rejects.toMatchObject({ code: "output_limit" });
  expect(call).toHaveBeenCalledTimes(1);
});
it("limits checkpoint bytes before trying to parse legacy history", async () => {
  const supervisor = createProcessSupervisor({ stateDirectory: directory });
  try {
    const pathName = path.join(directory, "bedrock-conversation.json");
    const resume = () =>
      invokeBedrock({
        directory,
        agent,
        role: "researcher",
        conversationId: "prior",
        prompt: "Next",
        timeoutMs: 5000,
        maxOutputBytes: 4096,
        signal: new AbortController().signal,
        supervisor,
        env: { AWS_BEARER_TOKEN_BEDROCK: "fixture-private" },
        mcp: [],
        sanitize: (text) => text,
      });
    await writeFile(pathName, "{");
    await expect(resume()).rejects.toMatchObject({ code: "continuity_failed" });
    await writeFile(pathName, "{".repeat(64000));
    await expect(resume()).rejects.toMatchObject({ code: "output_limit" });
    expect(converse).not.toHaveBeenCalled();
  } finally {
    await supervisor.close();
  }
});

it.each([
  { action: "halt", legacy: false },
  { action: "pause", legacy: false },
  { action: "halt", legacy: true },
] as const)(
  "sends the initial bundle once after $action at acknowledgement (legacy checkpoint $legacy) and forwards failed evidence cleanup",
  async ({ action, legacy }) => {
    let first = true;
    const port = fixtureRuntime({
      researcherNeedsInitialPrompt:
        runtime.researcherNeedsInitialPrompt?.bind(runtime),
      researcher: (input) =>
        runtime.researcher({
          ...input,
          onEvent(event) {
            input.onEvent(event);
            if (first && event.type === "conversation.created") {
              first = false;
              void app.execute("research.control", {
                sessionId: input.sessionId,
                action,
              });
            }
          },
        }),
    });
    const open = () =>
      createApplication({ runtime: port, dataDirectory: directory });
    let app = await open();
    try {
      const bank = await app.execute("banks.create", {
        name: "Research",
        questions: [{ id: "q", text: "Value?", expected: 42 }],
      });
      const { session } = await app.execute("research.launch", {
        baseline: { bankRevisionId: bank.id, agent },
        researcher: agent,
        objective: "Reduce measured token usage",
        allowedChanges: ["systemPrompt"],
      });
      const sessionId = session.id;
      await app.waitForIdle();
      const saved = await app.execute("research.get", { sessionId });
      expect(saved.session.status).toBe(
        action === "halt" ? "halted" : "paused",
      );
      expect(saved.session.conversationId).toBeTruthy();
      expect(saved.session.researcherInvocations ?? 0).toBe(0);
      expect(converse).not.toHaveBeenCalled();
      await app.close();
      if (legacy) {
        const root = path.join(directory, "research-conversations");
        const [sessionDirectory] = await readdir(root);
        const file = path.join(
          root,
          sessionDirectory!,
          "bedrock-conversation.json",
        );
        const checkpoint = JSON.parse(await readFile(file, "utf8"));
        checkpoint.messages.push({
          role: "user",
          content: [{ text: "Old instructions" }],
        });
        await writeFile(file, JSON.stringify(checkpoint));
      }
      app = await open();
      close.mockRejectedValueOnce(new Error("Failed to close"));
      converse.mockResolvedValueOnce(
        message("end_turn", {
          text: JSON.stringify({ control: "stop", disposition: "keep" }),
        }),
      );
      await app.execute("research.control", { sessionId, action: "resume" });
      await app.waitForIdle();
      const resumed = await app.execute("research.turn", {
        sessionId,
        index: 0,
      });
      expect(resumed.output.conversationId).toBe(saved.session.conversationId);
      const request = JSON.parse(String(converse.mock.calls[0]?.[1]?.body));
      expect(request.messages).toHaveLength(1);
      expect(request.messages[0].content[0].text).toBe(resumed.input);
      expect(JSON.parse(resumed.input)).toMatchObject({
        objective: "Reduce measured token usage",
        allowedChanges: ["systemPrompt"],
        baselineRun: { runId: session.baselineRunId },
      });
      expect(resumed.output).toMatchObject({
        control: "stop",
        cleanup: "unavailable",
        usage,
      });
      expect(
        (await app.execute("research.get", { sessionId })).session.status,
      ).toBe("halted");
      expect(
        await runtime.researcherNeedsInitialPrompt?.(
          sessionId,
          "bedrock",
          resumed.output.conversationId,
        ),
      ).toBe(false);
    } finally {
      await app.close();
    }
  },
);
it("passes only valid Retry-After delays to the scheduler", async () => {
  const now = Date.UTC(2026, 0, 1);
  vi.spyOn(Date, "now").mockReturnValue(now);
  for (const [header, delay] of [
    ["120", 120000],
    [new Date(now + 90000).toUTCString(), 90000],
    ["invalid", undefined],
    ["-2", undefined],
  ] as const) {
    converse.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": header } }),
    );
    const error = await execute().catch((error: unknown) => error);
    expect(error).toMatchObject({
      executionFailure: {
        category: "rate-limit",
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    });
    if (delay === undefined)
      expect(error).not.toHaveProperty("executionFailure.retryAfterMs");
    else expect(error).toHaveProperty("executionFailure.retryAfterMs", delay);
  }
});

it("blocks the next target when a missing answer follows unresolved bridge cleanup", async () => {
  close.mockRejectedValueOnce(new Error("cleanup failed"));
  converse.mockResolvedValueOnce(message("end_turn", { text: "Done" }));
  await expect(execute()).rejects.toMatchObject({
    code: "cleanup_failed",
    executionFailure: { category: "missing-answer", usage },
    evidence: { text: "Done", transcript: expect.any(Array) },
  });
  expect(runtime.targetCleanupBlocked).toBe(true);
  await expect(execute()).rejects.toMatchObject({
    code: "cleanup_failed",
    beforeAdmission: true,
  });
  expect(converse).toHaveBeenCalledOnce();
});

it.each([
  ['"stopReason":', '"stopReason":"end_turn","stopReason":'],
  ['"answer":', '"answer":41,"answer":'],
])(
  "rejects duplicate Converse %s before dispatch and retains known usage",
  async (key, repeated) => {
    const raw = (await message("tool_use", submit).text()).replace(
      key,
      repeated,
    );
    converse.mockResolvedValueOnce(new Response(raw));
    await expect(execute()).rejects.toMatchObject({
      code: "evidence_failure",
      message: expect.stringMatching(/duplicate/i),
      executionFailure: { usage },
    });
    expect(call).not.toHaveBeenCalled();
    expect(converse).toHaveBeenCalledOnce();
  },
);

it("leaves totals unknown for duplicate Converse usage even after a valid call", async () => {
  const raw = (await message("end_turn", { text: "Done" }).text()).replace(
    '"inputTokens":12',
    '"inputTokens":600,"inputTokens":10',
  );
  converse
    .mockResolvedValueOnce(message("tool_use", submit))
    .mockResolvedValueOnce(new Response(raw));
  const failure = await execute().catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: "evidence_failure",
    message: expect.stringMatching(/duplicate/i),
    evidence: {
      transcript: expect.arrayContaining([
        expect.objectContaining({ type: "usage", data: usage }),
      ]),
    },
  });
  expect(failure).not.toHaveProperty("executionFailure.usage");
  expect(call).toHaveBeenCalledOnce();
});
