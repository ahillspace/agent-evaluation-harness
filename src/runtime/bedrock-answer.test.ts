import { bedrockGateway } from "../../tests/fixtures/bedrock.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "../application/application.js";
import { agentSchema, type RuntimeEvent } from "../contracts.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import { immutableAnswerReceipt } from "./mcp-receipts.js";

const marker = "fixture-private";
const targetTimeoutMs = 10_000;
// Allow supervised MCP cleanup if the invocation reaches its deadline.
const helperTestTimeoutMs = targetTimeoutMs + 5_000;
const usage = { inputTokens: 12, outputTokens: 3 };
const agent = agentSchema.parse({
  harness: "bedrock",
  model: "fixture",
  connections: [
    {
      connectionId: "fixture",
      provider: "amazon-bedrock",
      settings: { region: "us-east-1" },
    },
  ],
});
const converse = bedrockGateway(agent);
const message = (stopReason: string, ...content: unknown[]) =>
  Response.json({
    output: { message: { role: "assistant", content } },
    stopReason,
    usage,
  });
const submission = (answer: string | undefined, toolUseId: string) => ({
  toolUse: { toolUseId, name: "answer_submit_answer", input: { answer } },
});

let directory: string;
let runtime: ReturnType<typeof createRuntime>;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "aeh-bedrock-answer-"));
  runtime = createRuntime({ stateDirectory: directory });
  vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
    env: { AWS_BEARER_TOKEN_BEDROCK: marker },
    secrets: [marker],
    mcp: [],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime.close();
  await rm(directory, { recursive: true, force: true });
});

function target(events: RuntimeEvent[], maxTurns = 1) {
  return runtime.execute({
    target: { kind: "managed", agent: { ...agent, settings: { maxTurns } } },
    question: { id: "q", text: "Which location?", tags: [] },
    artifactDirectory: directory,
    repetition: 1,
    attemptId: "attempt",
    runId: "run",
    timeoutMs: targetTimeoutMs,
    maxOutputBytes: 100000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    async checkpoint() {},
  });
}

it(
  "rejects protected answer arguments before dispatch and retains known usage",
  async () => {
    converse
      .mockResolvedValueOnce(message("tool_use", submission(marker, "first")))
      .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
    const events: RuntimeEvent[] = [];
    await expect(target(events)).rejects.toMatchObject({
      code: "evidence_failure",
      executionFailure: { usage },
    });
    expect(events.some((event) => event.type === "tool.started")).toBe(false);
    expect(JSON.stringify(events)).not.toContain(marker);
  },
  helperTestTimeoutMs,
);

it.each(['"East"', "1.00000000000000001"])(
  "returns the immutable receipt for a repeat %s at the tool limit",
  async (repeat) => {
    const raw = await message("tool_use", submission("East", "second")).text();
    converse
      .mockResolvedValueOnce(
        message("tool_use", submission("[REDACTED]", "first")),
      )
      .mockResolvedValueOnce(new Response(raw.replace('"East"', repeat)))
      .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
    const events: RuntimeEvent[] = [];
    await expect(target(events)).resolves.toMatchObject({
      answer: "[REDACTED]",
      usage: { inputTokens: 36, outputTokens: 9 },
    });
    expect(converse.mock.calls[2]?.[1]?.body).toContain(`"answer":${repeat}`);
    if (repeat[0] !== '"') expect(JSON.stringify(events)).toContain(repeat);
    expect(
      events.filter((event) => event.type === "tool.completed"),
    ).toMatchObject([
      { data: { content: [{ text: "Answer recorded." }] } },
      { data: { isError: true, content: [{ text: immutableAnswerReceipt }] } },
    ]);
  },
  helperTestTimeoutMs,
);

it(
  "counts cache once for both input conventions and stops research at the token ceiling",
  async () => {
    const researcher = vi.fn(fixtureRuntime().researcher);
    const app = await createApplication({
      dataDirectory: directory,
      runtime: fixtureRuntime({
        researcher,
        execute: runtime.execute.bind(runtime),
        summarizeActivity: runtime.summarizeActivity!.bind(runtime),
      }),
    });
    try {
      const reply = (inputTokens: number, stopReason: string, block: unknown) =>
        Response.json({
          output: { message: { role: "assistant", content: [block] } },
          stopReason,
          usage: {
            inputTokens,
            cacheReadInputTokens: 500,
            cacheWriteInputTokens: 100,
            outputTokens: 1,
            totalTokens: 603,
          },
        });
      converse
        .mockResolvedValueOnce(reply(2, "tool_use", submission("West", "a")))
        .mockResolvedValueOnce(reply(602, "end_turn", { text: "Done" }));
      const bank = await app.execute("banks.create", {
        name: "Fixture",
        questions: [{ id: "q", text: "Region?", expected: "West" }],
      });
      const { session } = await app.execute("research.launch", {
        baseline: {
          bankRevisionId: bank.id,
          agent,
          limits: { timeoutMs: targetTimeoutMs },
        },
        researcher: fixtureAgent,
        objective: "Improve",
        maxTotalTokens: 100,
      });
      await app.waitForIdle();
      const run = await app.execute("runs.get", {
        runId: session.baselineRunId,
      });
      expect(run.progress.completed).toBe(1);
      expect(run.performance?.target).toMatchObject({
        inputTokens: 1204,
        cachedInputTokens: 1000,
        outputTokens: 2,
      });
      expect(run.metrics?.tokens).toMatchObject({
        newInput: { value: 4 },
        cacheRead: { value: 1000 },
        cacheWrite: { value: 200 },
        total: { value: 1206 },
        peakCallContext: 602,
        modelCalls: { value: 2 },
      });
      expect(researcher).not.toHaveBeenCalled();
      expect(
        (await app.execute("research.get", { sessionId: session.id })).session
          .stopReason,
      ).toBe("Token budget reached.");
    } finally {
      await app.close();
    }
  },
  helperTestTimeoutMs,
);

it.each([
  { limit: 1, lossyLookup: false },
  { limit: 2, lossyLookup: false },
  { limit: 2, lossyLookup: true },
])(
  "checks mixed batches before dispatch with limit $limit and lossy lookup $lossyLookup",
  async ({ limit, lossyLookup }) => {
    vi.mocked(ConnectionService.prototype.materialize).mockResolvedValue({
      env: { AWS_BEARER_TOKEN_BEDROCK: marker },
      secrets: [marker],
      mcp: [
        {
          name: "fixture",
          command: process.execPath,
          args: [path.join(import.meta.dirname, "fixtures/mcp-context.mjs")],
          env: {},
          tools: ["lookup"],
        },
      ],
    });
    const first = [submission("South", "first")];
    if (limit === 2) first.push(submission("East", "second"));
    const mixed = message("tool_use", submission("North", "third"), {
      toolUse: {
        name: "fixture_lookup",
        toolUseId: "lookup",
        input: { filter: { mode: "error" } },
      },
    });
    converse
      .mockResolvedValueOnce(message("tool_use", ...first))
      .mockResolvedValueOnce(
        lossyLookup
          ? new Response(
              (await mixed.text()).replace('"error"', "1.00000000000000001"),
            )
          : mixed,
      )
      .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
    const events: RuntimeEvent[] = [];
    if (lossyLookup) {
      await expect(target(events, limit)).rejects.toMatchObject({
        code: "evidence_failure",
        executionFailure: { usage: { inputTokens: 24, outputTokens: 6 } },
      });
      expect(
        events.filter((event) => event.type === "tool.started"),
      ).toHaveLength(2);
    } else if (limit === 1) {
      await expect(target(events, limit)).rejects.toThrow("tool call limit");
      expect(
        events.filter((event) => event.type === "tool.started"),
      ).toHaveLength(1);
    } else {
      await expect(target(events, limit)).resolves.toMatchObject({
        answer: "South",
      });
      expect(
        events.filter((event) => event.type === "tool.started"),
      ).toHaveLength(4);
    }
  },
  helperTestTimeoutMs,
);

it(
  "charges rejected submissions against the tool limit",
  async () => {
    converse
      .mockResolvedValueOnce(
        message("tool_use", submission(undefined, "first")),
      )
      .mockResolvedValueOnce(message("tool_use", submission("South", "second")))
      .mockResolvedValueOnce(message("end_turn", { text: "Done" }));
    const events: RuntimeEvent[] = [];
    await expect(target(events)).rejects.toThrow("tool call limit");
    expect(
      events.filter((event) => event.type === "tool.started"),
    ).toHaveLength(1);
  },
  helperTestTimeoutMs,
);

it.each([
  [42, marker],
  [42, "[REDACTED]"],
  [42, "Supported"],
  [marker, "Equal"],
  ['fixture-"quoted"', "Equal"],
] as const)(
  "grades only unaltered Bedrock judgments in both assessment exports (%s, %s)",
  async (expected, explanation) => {
    const protectedInput = typeof expected === "string";
    if (protectedInput)
      vi.mocked(ConnectionService.prototype.materialize).mockResolvedValue({
        env: { AWS_BEARER_TOKEN_BEDROCK: expected },
        secrets: [expected],
        mcp: [],
      });
    const app = await createApplication({
      dataDirectory: directory,
      runtime: fixtureRuntime({
        execute: async () => ({
          answer: protectedInput ? "[REDACTED]" : 42,
          text: "Done",
        }),
        judge: runtime.judge.bind(runtime),
      }),
    });
    try {
      const bank = await app.execute("banks.create", {
        name: "Fixture",
        questions: [{ id: "q", text: "Count?", expected }],
      });
      converse.mockImplementation(async () =>
        message("end_turn", {
          text: JSON.stringify({ verdict: true, explanation }),
        }),
      );
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent: fixtureAgent,
        judge: { enabled: true, agent },
      });
      await app.waitForIdle();
      const runId = run.id;
      const saved = await app.execute("runs.assess", {
        runId,
        name: "Again",
        source: "llm",
      });
      if (protectedInput) expect(converse).not.toHaveBeenCalled();
      for (const passId of ["original_llm_" + runId, saved.id]) {
        const pass = await app.execute("runs.export-assessment", {
          runId,
          passId,
        });
        const result = pass.judgments[0]!;
        if (protectedInput) {
          expect(pass.coverage).toMatchObject({ judged: 0, errors: 1 });
          expect(result).toMatchObject({
            status: "error",
            explanation: expect.stringContaining("credential"),
            usage: { inputTokens: 0, outputTokens: 0 },
          });
          continue;
        }
        expect(result.usage).toEqual(usage);
        if (explanation === marker) {
          expect(pass.coverage).toMatchObject({ judged: 0, errors: 1 });
          expect(result).toMatchObject({
            status: "error",
            response: { text: expect.stringContaining("[REDACTED]") },
          });
          expect(JSON.stringify(pass)).not.toContain(marker);
        } else {
          expect(pass.coverage).toMatchObject({ judged: 1, correct: 1 });
          expect(result).toMatchObject({ status: "correct", explanation });
        }
      }
    } finally {
      await app.close();
    }
  },
);
