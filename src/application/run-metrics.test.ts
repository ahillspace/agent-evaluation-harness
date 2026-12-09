import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  agentSchema,
  evaluatorSettingsSchema,
  judgeSchema,
  limitsSchema,
  type AttemptRecord,
  type BankRevision,
  type Json,
  type ProviderActivity,
} from "../contracts.js";
import { Database } from "../storage/database.js";
import { RunMetricsProjection } from "./run-metrics.js";
import { UsageProjection } from "./usage-projection.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const createdAt = "2026-10-03T00:00:00.000Z";
const bank: BankRevision = {
  id: "bankrev1",
  bankId: "bank1",
  number: 1,
  createdAt,
  name: "Bank",
  questions: [
    { id: "q1", text: "One", expected: 1, tags: [] },
    { id: "q2", text: "Two", expected: 2, tags: [] },
    { id: "q3", text: "Three", expected: 3, tags: [] },
  ],
  digest: "bank-digest",
};

async function setup(harness = "claude") {
  const directory = await mkdtemp(join(tmpdir(), "aeh-run-metrics-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(join(directory, "catalog.sqlite"));
  cleanups.push(async () => db.close());
  db.insert("run", {
    id: "run",
    name: "run",
    createdAt,
    updatedAt: createdAt,
    status: "running",
    intent: "run",
    manifest: {
      bank,
      evaluator: {
        id: "eval1",
        bankId: "bank1",
        number: 1,
        createdAt,
        name: "Default",
        settings: evaluatorSettingsSchema.parse({}),
        digest: "evaluator-digest",
      },
      agent: agentSchema.parse({ harness, model: "fixture" }),
      questions: bank.questions,
      repetitions: 1,
      judge: judgeSchema.parse({}),
      limits: limitsSchema.parse({}),
      digest: "manifest-digest",
    },
  });
  const harnesses: string[] = [];
  const summarize = vi.fn((name: string, transcript: Json) => {
    harnesses.push(name);
    return (transcript as unknown as { activity?: ProviderActivity }).activity;
  });
  const projection = new RunMetricsProjection(
    db,
    new UsageProjection(db),
    summarize,
  );
  return { db, projection, summarize, harnesses };
}

type Slot = {
  id: string;
  status?: AttemptRecord["status"];
  number?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  };
  activity?: ProviderActivity;
  startedAt?: string;
  finishedAt?: string;
};
function result(db: Database, id: string, attempts: Slot[]) {
  db.insert("result", {
    id,
    runId: "run",
    questionId: "q1",
    repetition: 1,
    status: attempts.some((a) => (a.status ?? "completed") === "completed")
      ? "completed"
      : attempts.some((a) => a.status === "running")
        ? "running"
        : "failed",
    attemptIds: attempts.map((a) => a.id),
  });
  for (const [index, slot] of attempts.entries()) {
    const status = slot.status ?? "completed";
    const transcript = (slot.activity
      ? { activity: slot.activity }
      : null) as unknown as Json;
    db.insert("attempt", {
      id: slot.id,
      runId: "run",
      resultId: id,
      number: slot.number ?? index + 1,
      startedAt: slot.startedAt ?? createdAt,
      ...(status === "running"
        ? {}
        : { finishedAt: slot.finishedAt ?? "2026-10-03T00:00:10.000Z" }),
      status,
      ...(status === "completed"
        ? {
            output: {
              answer: 1,
              text: "1",
              ...(slot.usage ? { usage: slot.usage } : {}),
              ...(slot.activity ? { transcript } : {}),
            },
          }
        : status === "failed"
          ? {
              failure: {
                code: "target_failed",
                ...(slot.activity ? { transport: { transcript } } : {}),
                ...(slot.usage
                  ? {
                      classification: {
                        category: "unknown",
                        transient: false,
                        retrySafety: "unknown",
                        usage: slot.usage,
                      },
                    }
                  : {}),
              },
            }
          : {}),
    } as AttemptRecord);
  }
}

const claude = (
  calls: Array<[number, number, number]>,
  output: number,
  tools: ProviderActivity["tools"] = [],
): ProviderActivity => ({
  tokens: {
    newInputTokens: calls.reduce((sum, call) => sum + call[0], 0),
    cacheWriteTokens: calls.reduce((sum, call) => sum + call[1], 0),
    cacheReadTokens: calls.reduce((sum, call) => sum + call[2], 0),
    outputTokens: output,
  },
  modelCalls: calls.map(
    ([newInputTokens, cacheWriteTokens, cacheReadTokens]) => ({
      newInputTokens,
      cacheWriteTokens,
      cacheReadTokens,
    }),
  ),
  tools,
});
const inputOf = (calls: Array<[number, number, number]>) =>
  calls.flat().reduce((sum, value) => sum + value, 0);

it("reports every prompt token class, model calls, and per-call context from sealed transcripts", async () => {
  const { db, projection, harnesses } = await setup();
  const cold: Array<[number, number, number]> = [
    [3, 500, 0],
    [2, 40, 503],
  ];
  const warm: Array<[number, number, number]> = [
    [4, 10, 900],
    [1, 20, 914],
    [1, 5, 2000],
  ];
  const tiny: Array<[number, number, number]> = [[2, 0, 300]];
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: inputOf(cold), outputTokens: 90 },
      activity: claude(cold, 90),
    },
  ]);
  result(db, "r2", [
    {
      id: "a2",
      usage: { inputTokens: inputOf(warm), outputTokens: 40 },
      activity: claude(warm, 40),
    },
  ]);
  result(db, "r3", [
    {
      id: "a3",
      usage: { inputTokens: inputOf(tiny), outputTokens: 5 },
      activity: claude(tiny, 5),
    },
  ]);
  const { metrics } = projection.project("run");
  const all = { reported: 3, missing: 0, pending: 0 };
  expect(harnesses).toEqual(["claude", "claude", "claude"]);
  expect(metrics.tokens).toEqual({
    input: { value: 1048 + 3855 + 302, coverage: all },
    newInput: { value: 13, coverage: all },
    cacheWrite: { value: 575, coverage: all },
    cacheRead: { value: 503 + 3814 + 300, coverage: all },
    output: { value: 135, coverage: all },
    total: { value: 5205 + 135, coverage: all },
    modelCalls: { value: 6, coverage: all },
    inputPerQuestion: {
      mean: 5205 / 3,
      median: 1048,
      p90: 3855,
      maximum: 3855,
      measured: 3,
    },
    firstCallContext: { median: 503, measured: 3 },
    peakCallContext: 2006,
    warmStarts: { sessions: 2, measured: 3 },
  });
});

it("reports a class as not reported rather than zero when the provider omits it", async () => {
  const { db, projection } = await setup("codex");
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 1000, outputTokens: 50 },
      activity: {
        tokens: { newInputTokens: 400, cacheReadTokens: 600, outputTokens: 50 },
        tools: [],
      },
    },
  ]);
  const { metrics } = projection.project("run");
  const reported = { reported: 1, missing: 0, pending: 0 };
  const missing = { reported: 0, missing: 1, pending: 0 };
  expect(metrics.tokens).toMatchObject({
    input: { value: 1000, coverage: reported },
    newInput: { value: 400, coverage: reported },
    cacheWrite: { value: null, coverage: missing },
    cacheRead: { value: 600, coverage: reported },
    output: { value: 50, coverage: reported },
    total: { value: 1050, coverage: reported },
    modelCalls: { value: null, coverage: missing },
    firstCallContext: { median: null, measured: 0 },
    peakCallContext: null,
    warmStarts: { sessions: 0, measured: 0 },
  });
});

it("trusts transcript classes only when they reconcile with the sealed usage", async () => {
  const { db, projection } = await setup();
  const calls: Array<[number, number, number]> = [[3, 500, 0]];
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 999, outputTokens: 90 },
      activity: claude(calls, 90),
    },
  ]);
  result(db, "r2", [
    {
      id: "a2",
      usage: { inputTokens: 503, outputTokens: 1 },
      activity: claude(calls, 90),
    },
  ]);
  result(db, "r3", [
    { id: "a3", usage: { inputTokens: 503, outputTokens: 90 } },
  ]);
  const { metrics } = projection.project("run");
  const unreconciled = {
    value: null,
    coverage: { reported: 0, missing: 3, pending: 0 },
  };
  expect(metrics.tokens.input).toEqual({
    value: 2005,
    coverage: { reported: 3, missing: 0, pending: 0 },
  });
  expect(metrics.tokens.newInput).toEqual(unreconciled);
  expect(metrics.tokens.cacheWrite).toEqual(unreconciled);
  expect(metrics.tokens.cacheRead).toEqual(unreconciled);
  expect(metrics.tokens.modelCalls).toEqual(unreconciled);
  expect(metrics.tokens.firstCallContext).toEqual({
    median: null,
    measured: 0,
  });
});

it("classifies tool errors per tool and keeps harness tools apart from connection tools", async () => {
  const { db, projection } = await setup();
  const query = {
    name: "query-datasource",
    server: "tableau",
    source: "connection",
  } as const;
  const calls: Array<[number, number, number]> = [[1, 1, 1]];
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 3, outputTokens: 1 },
      activity: claude(calls, 1, [
        {
          ...query,
          error:
            "Input validation error: Invalid arguments for tool query-datasource",
        },
        { ...query, error: "MCP error -32602: Input validation error: bad" },
        { ...query, error: "Unrecognized arguments: limit" },
        { ...query, error: "Request failed: failed to authenticate user" },
        { ...query, error: "Unknown Field: Sales." },
        query,
        { name: "list-datasources", server: "tableau1", source: "connection" },
        {
          name: "submit_answer",
          server: "answer",
          source: "harness",
          error: "An answer is already recorded.",
        },
        { name: "Read", source: "harness", error: "File does not exist." },
        { name: "Read", source: "harness" },
      ]),
    },
  ]);
  const none = { validation: 0, authentication: 0, query: 0, other: 0 };
  const { metrics } = projection.project("run");
  expect(metrics.tools).toEqual({
    byTool: [
      {
        ...query,
        calls: 6,
        errors: { validation: 3, authentication: 1, query: 1, other: 0 },
      },
      {
        name: "list-datasources",
        server: "tableau1",
        source: "connection",
        calls: 1,
        errors: none,
      },
      {
        name: "Read",
        source: "harness",
        calls: 2,
        errors: { ...none, other: 1 },
      },
      {
        name: "submit_answer",
        server: "answer",
        source: "harness",
        calls: 1,
        errors: { ...none, other: 1 },
      },
    ],
    connectionCalls: 7,
    harnessCalls: 3,
    errors: { validation: 3, authentication: 1, query: 1, other: 2 },
    coverage: { reported: 1, missing: 0, pending: 0 },
  });
});

it("separates pending attempts, counts every attempt of a question, and reports reliability", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-03T00:00:02.000Z"));
  const { db, projection } = await setup();
  const calls: Array<[number, number, number]> = [[10, 0, 0]];
  result(db, "r1", [
    {
      id: "a1",
      status: "failed",
      usage: { inputTokens: 10, outputTokens: 1 },
      activity: claude(calls, 1),
      finishedAt: "2026-10-03T00:00:04.000Z",
    },
    {
      id: "a2",
      usage: { inputTokens: 10, outputTokens: 1 },
      activity: claude(calls, 1),
      finishedAt: "2026-10-03T00:00:10.000Z",
    },
  ]);
  result(db, "r2", [{ id: "a3", status: "running" }]);
  result(db, "r3", [{ id: "a4", status: "interrupted" }]);
  db.append({
    runId: "run",
    attemptId: "a2",
    type: "conversation.created",
    message: "Started",
  });
  const { metrics, performance } = projection.project("run");
  expect(metrics.tokens.input).toEqual({
    value: 20,
    coverage: { reported: 2, missing: 1, pending: 1 },
  });
  expect(metrics.tokens.modelCalls.coverage).toEqual({
    reported: 2,
    missing: 1,
    pending: 1,
  });
  expect(metrics.tokens.inputPerQuestion).toEqual({
    mean: 20,
    median: 20,
    p90: 20,
    maximum: 20,
    measured: 1,
  });
  expect(metrics.tools.coverage).toEqual({
    reported: 2,
    missing: 1,
    pending: 1,
  });
  expect(metrics.time.answerAfterStartupMs).toEqual({
    mean: 8000,
    median: 8000,
    p90: 8000,
    maximum: 8000,
    measured: 1,
  });
  expect(metrics.time.fullAttemptMs).toMatchObject({
    mean: 10000,
    measured: 1,
  });
  expect(metrics.time.startupMs).toMatchObject({ mean: 2000, measured: 1 });
  expect(metrics.time.durationMs).toBe(performance.durationMs);
  expect(metrics.reliability).toEqual({
    attempts: 4,
    retries: 1,
    answered: 1,
    failures: 1,
    interrupted: 1,
  });
});

it("reports the selected pass outcome and leaves it empty before assessment", async () => {
  const { db, projection } = await setup();
  result(db, "r1", [{ id: "a1", usage: { inputTokens: 1, outputTokens: 1 } }]);
  expect(projection.project("run").metrics.outcome).toBeNull();
  const coverage = {
    eligible: 3,
    answered: 3,
    judged: 2,
    correct: 1,
    incorrect: 1,
    unjudged: 1,
    errors: 0,
    excluded: 0,
    reviewed: 0,
    overridden: 0,
  };
  expect(
    projection.project("run", { id: "pass1", name: "Deterministic", coverage })
      .metrics.outcome,
  ).toEqual({
    passId: "pass1",
    name: "Deterministic",
    correct: 1,
    judged: 2,
    eligible: 3,
  });
});

it("reads each settled transcript once and never reads a running attempt", async () => {
  const { db, projection, summarize } = await setup();
  const calls: Array<[number, number, number]> = [[1, 1, 1]];
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 3, outputTokens: 1 },
      activity: claude(calls, 1),
    },
  ]);
  result(db, "r2", [{ id: "a2", status: "running" }]);
  projection.project("run");
  projection.project("run");
  expect(summarize).toHaveBeenCalledTimes(1);
});

it("falls back to sealed cache reads when the runtime cannot read transcripts", async () => {
  const { db } = await setup();
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 3, outputTokens: 1, cachedInputTokens: 1 },
      activity: claude([[1, 1, 1]], 1),
    },
  ]);
  const { metrics } = new RunMetricsProjection(
    db,
    new UsageProjection(db),
  ).project("run");
  expect(metrics.tokens.input.value).toBe(3);
  expect(metrics.tokens.newInput.value).toBeNull();
  expect(metrics.tokens.cacheRead.value).toBe(1);
  expect(metrics.tokens.modelCalls.value).toBeNull();
  expect(metrics.tools.coverage).toEqual({
    reported: 0,
    missing: 1,
    pending: 0,
  });
});
