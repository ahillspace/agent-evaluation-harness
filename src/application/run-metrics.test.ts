import { summarizeProviderActivity } from "../runtime/provider-activity.js";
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
  type AttemptSummary,
  type JevAssessmentRecord,
  type BankRevision,
  type Json,
  type ProviderActivity,
} from "../contracts.js";
import { Database } from "../storage/database.js";
import { runPerformance } from "./performance.js";
import { RunMetricsProjection } from "./run-metrics.js";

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

async function setup(harness = "claude", settings = {}) {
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
      agent: agentSchema.parse({ harness, model: "fixture", settings }),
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
  const projection = new RunMetricsProjection(db, summarize);
  return { db, projection, summarize, harnesses };
}

function evidence(db: Database) {
  const run = db.require("run", "run");
  return {
    run,
    results: db.list("result", { runId: run.id }),
    attempts: db.attemptSummaries(run.id),
    jevAssessments: db.jevSummaries(run.id),
  };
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
  const { metrics } = projection.project(evidence(db));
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

it.each([{}, { codeMode: true }, { codeMode: false }])(
  "retains known calls and marks the Codex reporting limit for %j",
  async (settings) => {
    const { db, projection } = await setup("codex", settings);
    result(db, "r1", [
      {
        id: "a1",
        activity: {
          tokens: {},
          tools: [{ source: "harness", name: "submit_answer" }],
        },
      },
    ]);
    const { tools } = projection.project(evidence(db)).metrics;
    expect(tools.harnessCalls).toBe(1);
    expect(tools.coverage.reported).toBe(1);
    expect(tools.coverage.excludesStandaloneCode).toBe(
      settings.codeMode === false ? undefined : true,
    );
  },
);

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
  const { metrics } = projection.project(evidence(db));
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
  const { metrics } = projection.project(evidence(db));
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
  const { metrics } = projection.project(evidence(db));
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
  const { metrics, performance } = projection.project(evidence(db));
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
  expect(projection.project(evidence(db)).metrics.outcome).toBeNull();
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
    projection.project(evidence(db), {
      id: "pass1",
      name: "Deterministic",
      coverage,
    }).metrics.outcome,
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
  projection.project(evidence(db));
  projection.project(evidence(db));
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
  const { metrics } = new RunMetricsProjection(db).project(evidence(db));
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

it.each([
  { modelCalls: [] },
  {
    modelCalls: [
      { newInputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 0 },
    ],
  },
])(
  "does not publish incomplete per-call evidence as a complete model-call count: %j",
  async ({ modelCalls }) => {
    const { db, projection } = await setup();
    result(db, "r1", [
      {
        id: "a1",
        usage: { inputTokens: 20, outputTokens: 1 },
        activity: {
          tokens: {
            newInputTokens: 20,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 1,
          },
          modelCalls,
        },
      },
    ]);
    const { tokens } = projection.project(evidence(db)).metrics;
    expect(tokens.newInput.value).toBe(20);
    expect(tokens.modelCalls.value).toBeNull();
    expect(tokens.firstCallContext).toEqual({ median: null, measured: 0 });
    expect(tokens.peakCallContext).toBeNull();
    expect(tokens.warmStarts.measured).toBe(0);
  },
);
it("requires matching output before recovering token classes", async () => {
  const { db, projection } = await setup();
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 20, outputTokens: 1 },
      activity: {
        tokens: { newInputTokens: 20, cacheWriteTokens: 0, cacheReadTokens: 0 },
      },
    },
  ]);
  expect(
    projection.project(evidence(db)).metrics.tokens.newInput.value,
  ).toBeNull();
});
it("preserves known inclusive call contexts independently of cache classes", async () => {
  const { db, projection } = await setup("bedrock");
  result(db, "r1", [
    {
      id: "a1",
      usage: { inputTokens: 1600, outputTokens: 3 },
      activity: {
        tokens: { newInputTokens: 1600, outputTokens: 3 },
        modelCalls: [
          { newInputTokens: 700, inputTokens: 700 },
          { newInputTokens: 900, inputTokens: 900 },
        ],
      },
    },
  ]);
  const { tokens } = projection.project(evidence(db)).metrics;
  expect(tokens.modelCalls.value).toBe(2);
  expect(tokens.firstCallContext).toEqual({ median: 700, measured: 1 });
  expect(tokens.peakCallContext).toBe(900);
  expect(tokens.cacheRead.value).toBeNull();
});

it("separates skipped, missing, pending and partially reported judge work", async () => {
  const { db } = await setup();
  for (const [attemptId, judge] of Object.entries({
    historicSkip: { judgeError: "Judge interrupted before admission." },
    skipped: { judgeError: "No admission", judgeSkipped: true },
    failed: {
      judgeError: "Bad response",
      judgeFailureUsage: { inputTokens: 10 },
    },
    unknown: { judgeError: "Request failed" },
  }))
    db.insert("assessment", {
      id: attemptId,
      runId: "run",
      resultId: attemptId,
      attemptId,
      ...judge,
      deterministic: { status: "correct", explanation: "Matched" },
    });
  for (const [id, fields] of Object.entries({
    historicSkip: {
      status: "error",
      error: { code: "not_evaluated", message: "No admission" },
    },
    skipped: { status: "error", admitted: false, usage: { inputTokens: 0 } },
    partial: {
      status: "error",
      admitted: true,
      usageReports: [{ usage: { inputTokens: 2 } }, {}],
    },
    pending: { status: "pending" },
  }))
    db.insert("jevAssessment", {
      id,
      runId: "run",
      ...fields,
    } as JevAssessmentRecord);
  expect(runPerformance(db, evidence(db)).judge).toMatchObject({
    calls: 4,
    inputTokens: 12,
    reporting: { inputTokens: { reported: 2, missing: 2, pending: 1 } },
  });
});

it("excludes only proven legacy judge skips from performance and budget usage", async () => {
  const { db } = await setup();
  const recovered = {
    id: "skipped",
    runId: "run",
    resultId: "skipped",
    attemptId: "skipped",
    deterministic: { status: "correct" as const, explanation: "Matched" },
    judgeError:
      "The engine stopped before the judge assessment was saved. Deterministic grading was recovered without another model call.",
  };
  const unavailable = {
    id: "unavailable",
    runId: "run",
    kind: "original",
    status: "error",
    error: {
      code: "unavailable",
      message: "No classification judge is configured.",
    },
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  } as JevAssessmentRecord;
  db.insert("assessment", recovered);
  db.insert("jevAssessment", unavailable);
  const interrupted = {
    ...unavailable,
    id: "before-request",
    usage: undefined,
    error: {
      code: "interrupted",
      message:
        "The engine stopped before the classification response was saved. Usage is unknown; the request was not retried.",
    },
  };
  db.insert("jevAssessment", interrupted);
  expect(runPerformance(db, evidence(db)).judge.calls).toBe(0);
  expect(db.settledResearchJudgeUsage(["run"])).toEqual([]);
  expect(db.require("assessment", recovered.id)).toEqual(recovered);
  expect(db.require("jevAssessment", unavailable.id)).toEqual(unavailable);
  expect(db.require("jevAssessment", interrupted.id)).toEqual(interrupted);

  db.insert("assessment", {
    ...recovered,
    id: "requested",
    resultId: "requested",
    attemptId: "requested",
    judgeRequest: { prompt: "Grade this" },
  });
  db.insert("jevAssessment", {
    ...interrupted,
    id: "during-request",
    request: { model: "fixture" },
  });
  db.insert("jevAssessment", {
    ...unavailable,
    id: "unknown",
    error: { code: "unavailable", message: "Service offline" },
    usage: undefined,
  });
  expect(runPerformance(db, evidence(db)).judge).toMatchObject({
    calls: 3,
    reporting: { inputTokens: { missing: 3 } },
  });
  expect(db.settledResearchJudgeUsage(["run"])).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

it("distinguishes legacy local credential failures from dispatched or uncertain calls", async () => {
  const { db } = await setup();
  const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const local = {
    id: "no-key",
    runId: "run",
    kind: "original",
    status: "error",
    error: {
      code: "authentication_failed",
      message: "The TypeSafe connection requires an API key.",
    },
    usage: zero,
  } as JevAssessmentRecord;
  db.insert("jevAssessment", local);
  db.insert("jevAssessment", {
    ...local,
    id: "other-local-error",
    error: { code: "configuration_error", message: "Invalid settings" },
  });
  expect(runPerformance(db, evidence(db)).judge.calls).toBe(0);
  expect(db.settledResearchJudgeUsage(["run"])).toEqual([]);
  expect(db.require("jevAssessment", local.id)).toEqual(local);

  db.insert("jevAssessment", {
    ...local,
    id: "rejected",
    request: { model: "fixture" },
    httpStatus: 401,
    response: { detail: "Unauthorized" },
    error: {
      code: "authentication_failed",
      message: "TypeSafe rejected the request (HTTP 401).",
    },
    usage: undefined,
  });
  db.insert("jevAssessment", { ...local, id: "saved-request", request: {} });
  db.insert("jevAssessment", { ...local, id: "remote", httpStatus: 403 });
  db.insert("jevAssessment", { ...local, id: "unknown", usage: undefined });
  db.insert("jevAssessment", {
    ...local,
    id: "incomplete",
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  expect(runPerformance(db, evidence(db)).judge).toMatchObject({
    calls: 5,
    reporting: {
      inputTokens: { reported: 3, missing: 2 },
      costUsd: { reported: 2, missing: 3 },
    },
  });
  const reports = db.settledResearchJudgeUsage(["run"]);
  expect(reports).toHaveLength(5);
  expect(reports.filter((usage) => usage?.costUsd === 0)).toHaveLength(2);
});

it("counts distinct OpenCode steps and tools within each attempt", async () => {
  const { db } = await setup("opencode");
  for (const attemptId of ["one", "two"]) {
    for (const id of ["a", "a", "b"]) {
      db.append({
        attemptId,
        runId: "run",
        type: "usage",
        message: "step",
        data: { id },
      });
      db.append({
        attemptId,
        runId: "run",
        type: "tool.completed",
        message: "tool",
        data: { type: "tool", callID: id },
      });
    }
  }
  expect(runPerformance(db, evidence(db)).target).toMatchObject({
    turns: 4,
    toolCalls: 4,
  });
});
it("counts a started and completed pair only once", async () => {
  const { db } = await setup();
  for (const type of ["tool.started", "tool.completed"])
    db.append({
      attemptId: "one",
      runId: "run",
      type,
      message: "tool",
      data: { id: "a" },
    });
  expect(runPerformance(db, evidence(db)).target.toolCalls).toBe(1);
});
it("computes elapsed time for runs larger than the function argument limit", async () => {
  const { db } = await setup();
  const attempt: AttemptSummary = {
    id: "a",
    runId: "run",
    resultId: "r",
    number: 1,
    status: "completed",
    hasOutput: true,
    startedAt: createdAt,
    finishedAt: "2026-10-03T00:00:02Z",
    answerAfterStartupMs: 1500,
  };
  db.update("run", {
    ...db.require("run", "run"),
    status: "completed",
    updatedAt: "2026-10-03T00:00:10Z",
  });
  const report = runPerformance(db, {
    ...evidence(db),
    attempts: Array<AttemptSummary>(150_000).fill(attempt),
  });
  expect(report).toMatchObject({
    durationMs: 10000,
    answerAfterStartupMs: { maximum: 1500 },
    answerLatencyMs: { minimum: 2000, maximum: 2000 },
  });
});

it("retains cached activities when a repeated scan exceeds the cache by one attempt", async () => {
  const { db, projection } = await setup();
  const attempts: AttemptSummary[] = Array.from({ length: 20_001 }, (_, i) => ({
    id: String(i),
    resultId: String(i),
    runId: "run",
    number: 1,
    status: "completed",
    startedAt: createdAt,
    hasOutput: true,
    usage: { inputTokens: 1, outputTokens: 1 },
  }));
  const read = vi.spyOn(db, "attemptTranscript").mockReturnValue({
    activity: { tokens: { newInputTokens: 1, outputTokens: 1 } },
  });
  const input = { ...evidence(db), attempts };
  const first = projection.project(input);
  expect(read).toHaveBeenCalledTimes(attempts.length);
  read.mockClear();
  const next = projection.project(input);
  expect(next.metrics.tokens.newInput).toEqual(first.metrics.tokens.newInput);
  expect(read).toHaveBeenCalledTimes(1);
});

it("counts one pending original request per attempt, excluding settled and skipped work", async () => {
  const { db } = await setup();
  for (const attemptId of ["done", "failed", "skipped", "new", "new"]) {
    db.append({
      runId: "run",
      attemptId,
      type: "judge.request",
      message: "test",
    });
  }
  for (const attemptId of ["done", "failed", "skipped"]) {
    db.insert("assessment", {
      id: attemptId,
      runId: "run",
      attemptId,
      resultId: attemptId,
      deterministic: { status: "correct", explanation: "ok" },
      ...(attemptId === "done"
        ? { judge: { verdict: true, usage: { inputTokens: 10 } } }
        : attemptId === "failed"
          ? { judgeError: "error", judgeFailureUsage: { inputTokens: 3 } }
          : { judgeError: "local", judgeSkipped: true }),
    });
  }
  expect(runPerformance(db, evidence(db)).judge).toMatchObject({
    calls: 3,
    inputTokens: 13,
    reporting: { inputTokens: { reported: 2, pending: 1, missing: 0 } },
  });
});

it.each([1600, 1601])(
  "reconciles mixed Bedrock cache reporting with %i sealed inputs",
  async (inputTokens) => {
    const { db, projection } = await setup("bedrock");
    const activity = summarizeProviderActivity(
      "bedrock",
      [
        { type: "usage", data: { inputTokens: 700, outputTokens: 1 } },
        {
          type: "usage",
          data: { inputTokens: 900, outputTokens: 2, cacheReadTokens: 600 },
        },
      ],
      [],
    );
    result(db, "r1", [
      { id: "a1", usage: { inputTokens, outputTokens: 3 }, activity },
    ]);
    const { tokens } = projection.project(evidence(db)).metrics;
    const matches = inputTokens === 1600;
    expect(tokens.modelCalls.value).toBe(matches ? 2 : null);
    expect(tokens.firstCallContext.median).toBe(matches ? 700 : null);
    expect(tokens.peakCallContext).toBe(matches ? 900 : null);
    expect(tokens.cacheRead.value).toBeNull();
  },
);
