import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Database } from "../storage/database.js";
import { researchBudgetReason } from "../domain/research-budget.js";
import { jsonSchema } from "../contracts.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { JevClassifier } from "../runtime/jev.js";
import { createApplication } from "./application.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
const judge = { connectionId: "fixture" };
const model = "jev-1.13.0";
const charge = { input_tokens: 97, output_tokens: 1 };
const exactCost = 0.000004074;
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "jev-recovery-"));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function setup(answer: string | number = 42) {
  const path = await directory();
  const redactionSecrets = vi.fn(async () => []);
  const classifier = new JevClassifier({
    freeze: async (binding) => binding,
    credentials: async () => ({ apiKey: "fixture-token" }),
    redactionSecrets,
  });
  const runtime = fixtureRuntime({
    classifier,
    execute: async () => ({
      answer,
      text: "42",
      transcript: ["private-trace-marker"],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
    }),
    researcher: async (input) => {
      input.onEvent({
        type: "conversation.created",
        message: "ready",
        data: { conversationId: "fixture" },
      });
      return {
        conversationId: "fixture",
        decision: "stop",
        message: "stop",
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
      };
    },
  });
  const open = async (dataDirectory = path) => {
    const app = await createApplication({ dataDirectory, runtime });
    cleanups.push(() => app.close());
    return app;
  };
  const app = await open();
  const bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Judge",
    settings: {},
  });
  const baseline = {
    bankRevisionId: bank.id,
    agent: fixtureAgent,
    limits: { timeoutMs: 5000, maxOutputBytes: 5000000 },
  };
  async function launch() {
    const runId = (await app.execute<"runs.launch">("runs.launch", baseline))
      .run.id;
    await app.waitForIdle();
    const { attempts } = await app.execute("runs.get", { runId });
    return { runId, attemptId: attempts[0]!.id, configuration: judge };
  }
  const http = vi.fn<typeof fetch>(async () =>
    Response.json({}, { status: 500 }),
  );
  vi.stubGlobal("fetch", http);
  return {
    app,
    open,
    path,
    baseline,
    launch,
    http,
    classifier,
    bank,
    redactionSecrets,
  };
}
it.each(["success", "disconnect"])(
  "exports Jev retry evidence after %s without copying it into derived passes",
  async (outcome) => {
    const { app, launch, http, path } = await setup();
    const { runId } = await launch();
    http.mockResolvedValueOnce(
      Response.json(
        { usage: { input_tokens: 15, output_tokens: 2 } },
        {
          status: 429,
          headers: { "retry-after": "0", "x-request-id": "retry" },
        },
      ),
    );
    if (outcome === "disconnect")
      http.mockRejectedValueOnce(new Error("Connection lost"));
    else
      http.mockResolvedValueOnce(
        Response.json({
          model: "jev-1.13.0",
          answers: {
            answer: {
              type: "choice",
              choice: "acceptable",
              confidence: 1,
              probabilities: { acceptable: 1, incorrect: 0 },
            },
          },
          usage: { input_tokens: 10, output_tokens: 1 },
        }),
      );
    const saved = await app.execute<"runs.assess">("runs.assess", {
      runId,
      name: "Retry evidence",
      source: "jev",
      jevJudge: judge,
    });
    const ref = { runId, passId: saved.id };
    const pass = await app.execute("runs.export-assessment", ref);
    const judgment = pass.judgments[0]!;
    const record = await app.execute("jev.get", {
      assessmentId: judgment.jevAssessmentId!,
    });
    expect(judgment.attempts).toEqual(record.attempts);
    expect(judgment.contextWindow).toBe("standard");
    if (outcome === "disconnect") {
      expect(judgment.usage).toBeUndefined();
      expect(judgment.usageReports).toMatchObject([
        { usage: { inputTokens: 15 } },
        {},
      ]);
    } else expect(judgment.usage?.inputTokens).toBe(25);
    const reviewed = await app.execute("runs.review-assessment", {
      runId,
      parentPassId: saved.id,
      name: "Review",
      overrides: [
        { resultId: judgment.resultId, verdict: null, note: "Check" },
      ],
    });
    const db = new Database(join(path, "workspace.sqlite"));
    try {
      expect(
        db.require("assessmentPass", reviewed.id).judgments[0],
      ).not.toHaveProperty("attempts");
    } finally {
      db.close();
    }
    const detail = await app.execute("runs.assessment", {
      runId,
      passId: reviewed.id,
    });
    expect(detail.judgments[0]?.attempts).toEqual(record.attempts);
    const live = await app.execute("runs.observe", { runId });
    expect(
      live.assessmentPasses?.find((p) => p.id === reviewed.id)?.judgments[0],
    ).not.toHaveProperty("attempts");
    expect(http).toHaveBeenCalledTimes(2);
  },
);
it("recovers only saved Jev requests as calls with unknown spend", async () => {
  const { app, baseline, http, redactionSecrets, open, path } = await setup();
  const before = await directory();
  const during = await directory();
  function snapshot(destination: string) {
    const db = new DatabaseSync(join(path, "workspace.sqlite"));
    try {
      db.prepare("VACUUM INTO ?").run(join(destination, "workspace.sqlite"));
    } finally {
      db.close();
    }
  }
  redactionSecrets.mockImplementationOnce(async () => {
    snapshot(before);
    return [];
  });
  http.mockImplementationOnce(async () => {
    snapshot(during);
    return Response.json({}, { status: 500 });
  });
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    ...baseline,
    jevJudge: judge,
  });
  await app.waitForIdle();
  for (const location of [before, during]) {
    const admitted = location === during;
    const db = new Database(join(location, "workspace.sqlite"));
    cleanups.push(async () => db.close());
    expect(db.list("jevAssessment")).toMatchObject([
      { admitted, status: "pending" },
    ]);
    const restored = await open(location);
    const view = await restored.execute("runs.get", { runId: run.id });
    const record = await restored.execute("jev.get", {
      assessmentId: view.jevAssessments[0]!.id,
    });
    expect(record.admitted).toBe(admitted);
    expect(record.request !== undefined).toBe(admitted);
    expect(record.error?.code).toBe("interrupted");
    expect(view.performance?.judge).toMatchObject({
      calls: admitted ? 1 : 0,
      costUsd: admitted ? null : 0,
      reporting: { inputTokens: { missing: admitted ? 1 : 0, pending: 0 } },
    });
    expect(db.settledResearchJudgeUsage([run.id])).toEqual(
      admitted ? [undefined] : [],
    );
  }
  expect(http).toHaveBeenCalledTimes(1);
});
it("uses the frozen timeout for saved comparisons after a completed research deadline", async () => {
  const { app, baseline, classifier } = await setup();
  const { session } = await app.execute<"research.launch">("research.launch", {
    baseline: { ...baseline, jevJudge: judge },
    researcher: fixtureAgent,
    objective: "Improve",
    maxDurationMs: 10000,
  });
  await app.waitForIdle();
  const runId = session.baselineRunId;
  const { attempts } = await app.execute("runs.get", { runId });
  const calls = vi.spyOn(classifier, "evaluate");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
  await app.execute("jev.preview", { runId, attemptId: attempts[0]!.id });
  const pass = await app.execute("runs.assess", {
    runId,
    name: "Saved",
    source: "jev",
  });
  await app.execute("runs.retry-assessment", { runId, passId: pass.id });
  expect(calls.mock.calls.map(([input]) => input.timeoutMs)).toEqual([
    5000, 5000, 5000,
  ]);
});
it("retains an oversized comparison without charging a call or unknown spend", async () => {
  const { app, baseline, http } = await setup("x".repeat(2100000));
  const { session } = await app.execute<"research.launch">("research.launch", {
    baseline: { ...baseline, jevJudge: judge },
    researcher: fixtureAgent,
    objective: "Improve",
    maxTotalTokens: 1000,
    maxCostUsd: 1,
  });
  await app.waitForIdle();
  const run = await app.execute("runs.get", { runId: session.baselineRunId });
  const record = await app.execute("jev.get", {
    assessmentId: run.jevAssessments[0]!.id,
  });
  expect(record.error?.code).toBe("capacity_exceeded");
  expect(record.request).toBeDefined();
  expect(http).not.toHaveBeenCalled();
  expect(record.usage).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });
  expect(run.performance?.judge.calls).toBe(0);
  const research = await app.execute("research.get", { sessionId: session.id });
  expect(research.session.turns).toHaveLength(1);
}, 20000);
it("cancels preview retries on shutdown and settles the interrupted assessment before closing", async () => {
  const { app, launch, http, open } = await setup();
  const input = await launch();
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  http.mockImplementationOnce(async () => {
    started();
    return Response.json({}, { status: 429, headers: { "retry-after": "0" } });
  });
  const task = app.execute<"jev.preview">("jev.preview", input);
  await pending;
  await app.close();
  const record = await task;
  expect(http).toHaveBeenCalledTimes(1);
  expect(
    (await (await open()).execute("jev.get", { assessmentId: record.id })).error
      ?.code,
  ).toBe("interrupted");
});
it("preserves redacted rejection history and partial usage if a long context retry is interrupted", async () => {
  const { app, launch, http, path, open } = await setup();
  const input = await launch();
  const snapshot = await directory();
  http
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "max_tokens_exceeded" } },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        { usage: { input_tokens: 15, output_tokens: 2 } },
        {
          status: 429,
          headers: { "retry-after": "0", "x-request-id": "retry" },
        },
      ),
    )
    .mockImplementationOnce(async () => {
      const db = new DatabaseSync(join(path, "workspace.sqlite"));
      try {
        db.prepare("VACUUM INTO ?").run(join(snapshot, "workspace.sqlite"));
      } finally {
        db.close();
      }
      throw new Error("interrupted");
    });
  const record = await app.execute<"jev.preview">("jev.preview", input);
  const restored = await open(snapshot);
  const recovered = await restored.execute("jev.get", {
    assessmentId: record.id,
  });
  expect(recovered.error?.code).toBe("interrupted");
  expect(recovered.attempts).toEqual(record.attempts);
  expect(recovered.contextWindow).toBe("long");
  expect(recovered.usage).toBeUndefined();
  expect(http).toHaveBeenCalledTimes(3);
  for (const workspace of [app, restored]) {
    const { performance } = await workspace.execute("runs.get", {
      runId: input.runId,
    });
    expect(performance?.judge).toMatchObject({
      inputTokens: 15,
      outputTokens: 2,
      calls: 1,
      reporting: { inputTokens: { reported: 1, missing: 1 } },
    });
  }
});
it("rechecks settled research spending after preparing the first request", async () => {
  const { app, baseline, redactionSecrets, http, path } = await setup();
  const db = new Database(join(path, "workspace.sqlite"));
  cleanups.push(async () => db.close());
  redactionSecrets.mockImplementationOnce(async () => {
    await vi.waitFor(() =>
      expect(db.list("jevAssessment", { status: "error" })).toHaveLength(1),
    );
    return [];
  });
  http.mockImplementation(async () =>
    Response.json({ model, usage: charge }, { status: 500 }),
  );
  const { session } = await app.execute<"research.launch">("research.launch", {
    baseline: {
      ...baseline,
      limits: { concurrency: 2 },
      repetitions: 2,
      jevJudge: judge,
    },
    researcher: fixtureAgent,
    objective: "Improve",
    maxTotalTokens: 100,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: session.baselineRunId });
  expect(redactionSecrets).toHaveBeenCalledTimes(2);
  expect(http).toHaveBeenCalledTimes(1);
  expect(view.performance?.judge).toMatchObject({ calls: 1, inputTokens: 97 });
  expect(view.jevAssessments).toContainEqual(
    expect.objectContaining({
      admitted: false,
      error: expect.objectContaining({ code: "budget_exhausted" }),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    }),
  );
});
it.each([
  { stop: "crash", charged: true },
  { stop: "crash", charged: false },
  { stop: "shutdown", charged: false },
])(
  "resumes after $stop during Retry-After with charged=$charged",
  async ({ stop, charged }) => {
    const { app, baseline, http, path, open } = await setup();
    http.mockResolvedValueOnce(
      Response.json(charged ? { model, usage: charge } : { error: "busy" }, {
        status: 429,
        headers: { "retry-after": "30" },
      }),
    );
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      {
        baseline: { ...baseline, jevJudge: judge },
        researcher: fixtureAgent,
        objective: "Improve",
        maxTotalTokens: 200,
        maxCostUsd: 1,
      },
    );
    const runId = session.baselineRunId;
    await vi.waitFor(async () => {
      const view = await app.execute("runs.get", { runId });
      expect(view.jevAssessments).toHaveLength(1);
      const record = await app.execute("jev.get", {
        assessmentId: view.jevAssessments[0]!.id,
      });
      expect(record.retryWaiting).toBe(true);
      expect(record.attempts).toMatchObject([{ status: 429 }]);
    });
    const snapshot = stop === "crash" ? await directory() : path;
    if (stop === "crash") {
      const db = new DatabaseSync(join(path, "workspace.sqlite"));
      try {
        db.prepare("VACUUM INTO ?").run(join(snapshot, "workspace.sqlite"));
      } finally {
        db.close();
      }
    }
    await app.close();
    const restored = await open(snapshot);
    const view = await restored.execute("runs.get", { runId });
    expect(view.jevAssessments[0]).toMatchObject({
      error: { code: "interrupted" },
      usage: charged
        ? { inputTokens: 97, outputTokens: 1, costUsd: exactCost }
        : { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    });
    expect(view.performance?.judge.reporting?.inputTokens).toEqual({
      reported: 1,
      missing: 0,
      pending: 0,
    });
    const sessionId = session.id;
    await restored.execute("research.control", { sessionId, action: "resume" });
    await restored.waitForIdle();
    const result = await restored.execute("research.get", { sessionId });
    expect(result.session.turns).toHaveLength(1);
    expect(http).toHaveBeenCalledTimes(1);
  },
);
it.each([
  {
    status: 400,
    body: { model, usage: charge, error: { code: "max_tokens_exceeded" } },
  },
  {
    status: 429,
    body: { model, usage: { input_tokens: "125", output_tokens: "5" } },
  },
])(
  "does not admit a blocked retry after HTTP $status",
  async ({ status, body }) => {
    const { app, baseline, http } = await setup();
    http.mockResolvedValueOnce(
      Response.json(body, { status, headers: { "retry-after": "0" } }),
    );
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      {
        baseline: { ...baseline, jevJudge: judge },
        researcher: fixtureAgent,
        objective: "Improve",
        maxTotalTokens: 100,
      },
    );
    await app.waitForIdle();
    const view = await app.execute("runs.get", {
      runId: session.baselineRunId,
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(view.jevAssessments[0]).toMatchObject({
      error: { code: "budget_exhausted" },
      contextWindow: "standard",
    });
    expect(view.performance?.judge.inputTokens).toBe(
      status === 400 ? 97 : null,
    );
  },
);
it("displays a partial report without supplying incomplete budget totals", async () => {
  const { app, launch, http } = await setup();
  const input = await launch();
  http.mockResolvedValueOnce(Response.json({ usage: { input_tokens: 31 } }));
  const record = await app.execute<"jev.preview">("jev.preview", input);
  expect(record.usage).toBeUndefined();
  const { performance } = await app.execute("runs.get", { runId: input.runId });
  expect(performance?.judge).toMatchObject({
    inputTokens: 31,
    outputTokens: null,
    calls: 1,
  });
});
it("does not deserialize completed transcripts for recovery when Jev is disabled", async () => {
  const { app, launch, open } = await setup();
  await launch();
  await app.close();
  const parse = vi.spyOn(JSON, "parse");
  await open();
  expect(
    parse.mock.calls.some(([value]) => value.includes("private-trace-marker")),
  ).toBe(false);
});
it("does not synthesize a missing Jev assessment for excluded answers on restart", async () => {
  const { app, open, bank, baseline, http } = await setup();
  const draft = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Excluded",
    settings: {
      referenceDisposition: "needs_review",
      referenceNote: "Disputed",
    },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    ...baseline,
    jevJudge: judge,
    evaluatorRevisionId: evaluator.id,
  });
  await app.waitForIdle();
  await app.close();
  const restored = await open();
  expect(
    (await restored.execute("runs.get", { runId: run.id })).jevAssessments,
  ).toEqual([]);
  expect(http).not.toHaveBeenCalled();
});
async function legacyAssessment() {
  const { app, open, launch, path } = await setup();
  const input = await launch();
  const fixture = await app.execute<"jev.preview">("jev.preview", input);
  const {
    admitted: _admitted,
    usageReports: _reports,
    attempts: _attempts,
    httpStatus: _status,
    response: _response,
    contextWindow: _context,
    ...base
  } = fixture;
  await app.close();
  return { open, input, base, path };
}
it("projects legacy local rejections and retained token reports without rewriting sealed evidence", async () => {
  const { open, input, base, path } = await legacyAssessment();
  const db = new Database(join(path, "workspace.sqlite"));
  const local = {
    ...base,
    id: "legacy-local",
    kind: "original" as const,
    published: true,
    error: {
      code: "capacity_exceeded",
      message:
        "The complete Jev answer comparison exceeds the local 2 MiB request byte limit. No answer or reference content was truncated; this byte guard is separate from provider token capacity.",
    },
  };
  const remote = {
    ...local,
    id: "legacy-http",
    httpStatus: 422,
    response: { detail: "too long" },
    attempts: [{ status: 422, response: { detail: "too long" } }],
  };
  const partial = {
    ...base,
    id: "legacy-partial",
    response: { usage: { input_tokens: 31 } },
    attempts: [{ status: 200, response: { usage: { input_tokens: 31 } } }],
  };
  const interrupted = {
    ...base,
    id: "legacy-interrupted",
    attempts: [
      {
        status: 429,
        response: { usage: { input_tokens: 12, output_tokens: 2 } },
      },
    ],
  };
  const records = [local, remote, partial, interrupted];
  try {
    for (const record of records) db.insert("jevAssessment", record);
  } finally {
    db.close();
  }
  const restored = await open();
  const { performance, jevAssessments } = await restored.execute("runs.get", {
    runId: input.runId,
  });
  expect(jevAssessments.find((a) => a.id === local.id)?.admitted).toBe(false);
  expect(jevAssessments.find((a) => a.id === remote.id)?.admitted).not.toBe(
    false,
  );
  expect(performance?.judge).toMatchObject({
    calls: 4,
    inputTokens: 43,
    outputTokens: 2,
    reporting: {
      inputTokens: { reported: 2, missing: 3 },
      outputTokens: { reported: 1, missing: 4 },
    },
  });
  for (const record of records)
    expect(
      await restored.execute("jev.get", { assessmentId: record.id }),
    ).toEqual(record);
  await restored.close();
  const reopened = new Database(join(path, "workspace.sqlite"));
  try {
    expect(reopened.settledResearchJudgeUsage([input.runId])).toEqual([
      undefined,
    ]);
  } finally {
    reopened.close();
  }
});

const lastUsage = { input_tokens: 30, output_tokens: 1 };
it.each([undefined, true])(
  "distinguishes malformed retry counts from absent usage in saved receipts (admitted %s)",
  async (admitted) => {
    const { open, input, base, path } = await legacyAssessment();
    const db = new Database(join(path, "workspace.sqlite"));
    const response = { model, usage: lastUsage };
    const usage = { inputTokens: 30, outputTokens: 1, costUsd: 0.00000126 };
    try {
      for (const prior of [
        { model },
        { model, usage: { input_tokens: "125", output_tokens: "5" } },
      ]) {
        db.insert("jevAssessment", {
          ...base,
          id: prior.usage ? "malformed" : "absent",
          kind: "original",
          admitted,
          response,
          attempts: jsonSchema.parse([
            { status: 429, response: prior },
            { status: 500, response },
          ]),
          usage,
        });
      }
      expect(db.settledResearchJudgeUsage([input.runId])).toEqual([
        usage,
        undefined,
      ]);
    } finally {
      db.close();
    }
    const app = await open();
    const view = await app.execute("runs.get", { runId: input.runId });
    const malformed = view.jevAssessments.find((a) => a.id === "malformed")!;
    expect(malformed.usage).toBeUndefined();
    expect(malformed.usageReports).toMatchObject([{}, { usage }]);
    expect(
      (await app.execute("jev.get", { assessmentId: "malformed" })).usage,
    ).toEqual(usage);
  },
);
it.each([
  {
    name: "successful rounded cost",
    status: 200,
    prior: undefined,
    usage: charge,
    persisted: {
      inputTokens: 97,
      outputTokens: 1,
      costUsd: 0.0000040739999999999994,
    },
    expected: { inputTokens: 97, outputTokens: 1, costUsd: exactCost },
    reason: "Cost budget reached.",
  },
  {
    name: "known model on HTTP error",
    status: 500,
    prior: undefined,
    usage: charge,
    persisted: { inputTokens: 97, outputTokens: 1 },
    expected: { inputTokens: 97, outputTokens: 1, costUsd: exactCost },
    reason: "Cost budget reached.",
  },
  {
    name: "reported retry and HTTP error",
    status: 500,
    prior: { model, usage: { input_tokens: 1000, output_tokens: 1 } },
    usage: lastUsage,
    persisted: { inputTokens: 1030, outputTokens: 2 },
    expected: { inputTokens: 1030, outputTokens: 2, costUsd: 0.00004326 },
    reason: "Cost budget reached.",
  },
  {
    name: "mixed models",
    status: 200,
    prior: {
      model: "unknown-model",
      usage: { input_tokens: 1000, output_tokens: 1 },
    },
    usage: lastUsage,
    persisted: { inputTokens: 1030, outputTokens: 2, costUsd: 0.00004326 },
    expected: { inputTokens: 1030, outputTokens: 2 },
    reason: "Cost usage is unavailable",
  },
  {
    name: "input-only retry",
    status: 200,
    prior: { model, usage: { input_tokens: 1000 } },
    usage: lastUsage,
    persisted: { inputTokens: 30, outputTokens: 1, costUsd: 0.00000126 },
    expected: undefined,
    reason: "Cost usage is unavailable",
  },
])(
  "reconciles legacy $name from physical reports for display and admission",
  async ({ status, prior, usage, persisted, expected, reason }) => {
    const { open, input, base, path } = await legacyAssessment();
    const db = new Database(join(path, "workspace.sqlite"));
    const response = { model, usage };
    const historical = {
      ...base,
      id: "legacy-billed",
      status: status === 200 ? ("completed" as const) : ("error" as const),
      kind: "original" as const,
      published: true,
      error: status === 200 ? undefined : base.error,
      response,
      attempts: jsonSchema.parse([
        ...(prior ? [{ status: 429, response: prior }] : []),
        { status, response },
      ]),
      usage: persisted,
    };
    try {
      db.insert("jevAssessment", historical);
    } finally {
      db.close();
    }
    const restored = await open();
    const view = await restored.execute("runs.get", { runId: input.runId });
    const projection = view.jevAssessments.find(
      (item) => item.id === historical.id,
    )!;
    expect(projection.usage).toEqual(expected);
    expect(view.performance?.judge.inputTokens).toBe(prior ? 1030 : 97);
    if (!expected)
      expect(projection.usageReports).toMatchObject([
        { usage: { inputTokens: 1000 } },
        { usage: { inputTokens: 30, outputTokens: 1 } },
      ]);
    expect(
      (await restored.execute("jev.get", { assessmentId: historical.id }))
        .usage,
    ).toEqual(persisted);
    await restored.close();
    const reopened = new Database(join(path, "workspace.sqlite"));
    try {
      const reports = reopened.settledResearchJudgeUsage([input.runId]);
      expect(reports).toEqual([expected]);
      const session = {
        id: "session",
        createdAt: new Date().toISOString(),
        runIds: [input.runId],
        configuration: {
          maxTargetInvocations: 10,
          maxDurationMs: 60000,
          maxCostUsd: exactCost,
        },
      };
      expect(researchBudgetReason(session, 1, reports)).toContain(reason);
      if (!expected)
        expect(
          researchBudgetReason(
            {
              ...session,
              configuration: { ...session.configuration, maxTotalTokens: 500 },
            },
            1,
            reports,
          ),
        ).toContain("Token usage is unavailable");
    } finally {
      reopened.close();
    }
  },
);

it("seals deeply nested Jev rejections and preserves preview publication, usage and export after restart", async () => {
  const { app, launch, http, open } = await setup();
  const input = await launch();
  const detail = "[".repeat(997) + "42" + "]".repeat(997);
  http.mockImplementation(async () =>
    Response.json(
      { model, usage: charge, detail: JSON.parse(detail) },
      { status: 422 },
    ),
  );
  const { runId } = input;
  const pass = await app.execute<"runs.assess">("runs.assess", {
    runId,
    name: "Rejection",
    source: "jev",
    jevJudge: judge,
  });
  const view = await app.execute("runs.get", { runId });
  expect(view.jevAssessments[0]).toMatchObject({
    status: "error",
    usage: { inputTokens: 97 },
  });
  expect(JSON.stringify(view.jevAssessments)).not.toContain(detail);
  expect(view.jevAssessments[0]).not.toHaveProperty("encodedEvidence");
  const preview = await app.execute<"jev.preview">("jev.preview", input);
  expect(preview.status).toBe("error");
  await app.close();
  const reopened = await open();
  const published = await reopened.execute<"jev.publish">("jev.publish", {
    assessmentId: preview.id,
  });
  const exported = await reopened.execute("runs.export-assessment", {
    runId,
    passId: pass.id,
  });
  for (const record of [published, exported.judgments[0]!]) {
    expect(JSON.stringify(record.response)).toContain(detail);
    expect(JSON.stringify(record.attempts)).toContain(detail);
    expect(record.usage?.inputTokens).toBe(97);
  }
  expect(http).toHaveBeenCalledTimes(2);
});
