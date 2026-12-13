import { mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import {
  jevProfileSettingsSchema,
  type CommandInput,
  type RuntimePort,
} from "../contracts.js";
import { JevClassifier } from "../runtime/jev.js";
import { ConnectionService } from "../runtime/connections.js";
import { createRuntime } from "../runtime/index.js";
import { ProcessSupervisor } from "../runtime/process-supervisor.js";
import { ManagedTargetAdapter } from "../runtime/targets/managed.js";
import { TargetRegistry } from "../runtime/targets/registry.js";
import { HarnessUsage } from "../runtime/usage.js";
import { Database } from "../storage/database.js";
import { checkResearchBudget } from "./research-budget.js";
import { UsageProjection } from "./usage-projection.js";
import { createApplication } from "./application.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const usage = { inputTokens: 1, outputTokens: 0, costUsd: 0.01 };
const answer = { answer: 42, text: "42", usage };
const judge = { enabled: true, agent };
const finish = {
  conversationId: "same",
  message: "done",
  control: "stop" as const,
  usage,
};
async function start(
  overrides: Partial<RuntimePort>,
  config: Partial<CommandInput<"research.launch">>,
  baseline: {
    agent?: typeof agent;
    judge?: typeof judge;
    jevJudge?: { connectionId: string };
    limits?: { concurrency: number };
  } = {},
  count = 1,
) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "research-budget-"));
  cleanup.push(() => rm(dataDirectory, { recursive: true, force: true }));
  const runtime = fixtureRuntime({
    execute: async () => answer,
    researcher: async () => finish,
    ...overrides,
  });
  const app = await createApplication({ dataDirectory, runtime });
  cleanup.push(() => app.close());
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Bank",
    questions: Array.from({ length: count }, (_, index) => ({
      id: "q" + index,
      text: "Q" + index,
      expected: "PRIVATE_REFERENCE",
    })),
  });
  if (baseline.jevJudge)
    await app.execute("jev.profiles.publish", {
      bankId: bank.bankId,
      name: "Profile",
      settings: jevProfileSettingsSchema.parse({}),
    });
  const started = await app.execute<"research.launch">("research.launch", {
    baseline: { bankRevisionId: bank.id, agent, ...baseline },
    researcher: agent,
    objective: "Improve accuracy",
    ...config,
  });
  const sessionId = started.session.id;
  return {
    app,
    dataDirectory,
    sessionId,
    runId: started.session.baselineRunId,
  };
}

async function launch(...input: Parameters<typeof start>) {
  const fixture = await start(...input);
  const { app, sessionId } = fixture;
  await app.waitForIdle();
  const { session } = await app.execute("research.get", { sessionId });
  return { ...fixture, session };
}

function queuedTargets() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dispatch = vi.fn<RuntimePort["execute"]>(async ({ signal }) => {
    await gate;
    signal.throwIfAborted();
    return answer;
  });
  const registry = new TargetRegistry(
    [new ManagedTargetAdapter(async (agent) => agent, dispatch)],
    1,
  );
  const waiting = vi.fn();
  const execute: RuntimePort["execute"] = (input) =>
    registry.invoke({
      ...input,
      onEvent(event) {
        if (event.type === "target.waiting") waiting();
        input.onEvent(event);
      },
    });
  return { dispatch, release, waiting, execute, close: () => registry.close() };
}

it("refuses queued targets after an admitted sibling settles at the ceiling", async () => {
  const queue = queuedTargets();
  // Keep the second call active until the first response is durably saved.
  queue.dispatch.mockImplementationOnce(async () => {
    await vi.waitFor(() => expect(queue.waiting).toHaveBeenCalledTimes(2));
    return answer;
  });
  const { app, runId, sessionId } = await start(
    queue,
    { maxTotalTokens: 1 },
    { limits: { concurrency: 3 } },
    3,
  );
  try {
    await vi.waitFor(async () => {
      const run = await app.execute("runs.get", { runId });
      expect(run.progress.completed).toBe(1);
    });
  } finally {
    queue.release();
  }
  await app.waitForIdle();
  const { session } = await app.execute("research.get", { sessionId });
  expect(queue.dispatch).toHaveBeenCalledTimes(2);
  expect(session.stopReason).toBe("Token budget reached.");
  const run = await app.execute("runs.get", { runId });
  expect(run.progress.completed).toBe(2);
  expect(
    run.events.filter((e) => e.type === "run.budget.exhausted"),
  ).toHaveLength(1);
});

it.each([
  { maxTotalTokens: 100 },
  { maxCostUsd: 1 },
  { maxTargetInvocations: 2 },
])("resumes a target paused before dispatch under %j", async (limits) => {
  const queue = queuedTargets();
  const { app, runId, sessionId } = await start(
    queue,
    limits,
    { limits: { concurrency: 2 } },
    2,
  );
  try {
    await vi.waitFor(() => expect(queue.waiting).toHaveBeenCalledOnce());
    await app.execute("research.control", { sessionId, action: "pause" });
  } finally {
    queue.release();
  }
  await app.waitForIdle();
  await app.execute("research.control", { sessionId, action: "resume" });
  await app.waitForIdle();
  const run = await app.execute("runs.get", { runId });
  expect(run.progress.completed).toBe(2);
  expect(queue.dispatch).toHaveBeenCalledTimes(2);
  expect(run.attempts).toHaveLength(3);
  expect(run.performance).toMatchObject({ attempts: 2, retries: 0 });
  expect(run.attempts.find((a) => a.status === "interrupted")).toMatchObject({
    notDispatched: true,
  });
  expect(run.performance?.target.reporting?.inputTokens).toEqual({
    reported: 2,
    missing: 0,
    pending: 0,
  });
  expect(run.metrics?.tokens.input.coverage.missing).toBe(0);
  const turn = await app.execute("research.turn", { sessionId, index: 0 });
  expect(JSON.parse(turn.input).baselineRun.tokens).toBe(2);
});

it.each([
  { contrary: "none", maxTotalTokens: 100 },
  { contrary: "none", maxTotalTokens: undefined },
  { contrary: "usage", maxTotalTokens: 100 },
  { contrary: "activity", maxTotalTokens: 100 },
])(
  "reopens a historical paused waiter under %j",
  async ({ contrary, maxTotalTokens }) => {
    // Reproduce the older writer before the interrupted attempt is sealed.
    const update = Database.prototype.update;
    const writer = vi
      .spyOn(Database.prototype, "update")
      .mockImplementation(function (this: Database, kind, row) {
        if (kind === "attempt" && "notDispatched" in row) {
          const { notDispatched: _, ...prior } = row;
          if (contrary === "usage" && prior.failure?.classification)
            prior.failure.classification.usage = usage;
          if (contrary === "activity")
            this.append({
              runId: prior.runId,
              attemptId: prior.id,
              type: "conversation.created",
              message: "Provider started",
            });
          return update.call(this, kind, prior);
        }
        return update.call(this, kind, row);
      });
    const queue = queuedTargets();
    const { app, runId, sessionId, dataDirectory } = await start(
      queue,
      { maxTargetInvocations: 2, maxTotalTokens },
      { limits: { concurrency: 2 } },
      2,
    );
    try {
      await vi.waitFor(() => expect(queue.waiting).toHaveBeenCalledOnce());
      await app.execute("research.control", { sessionId, action: "pause" });
    } finally {
      queue.release();
    }
    await app.waitForIdle();
    await app.close();
    writer.mockRestore();
    const catalog = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
    cleanup.push(async () => catalog.close());
    const sealed = catalog.prepare(
      "SELECT value FROM records WHERE kind='attempt' AND status='interrupted'",
    );
    const before = sealed.get()!.value;
    expect(JSON.parse(String(before))).not.toHaveProperty("notDispatched");
    const execute = vi.fn(async () => answer);
    const reopened = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime({ execute, researcher: async () => finish }),
    });
    cleanup.push(() => reopened.close());
    await reopened.execute("research.control", { sessionId, action: "resume" });
    await reopened.waitForIdle();
    const run = await reopened.execute("runs.get", { runId });
    expect(sealed.get()!.value).toBe(before);
    expect(execute).toHaveBeenCalledTimes(contrary === "none" ? 1 : 0);
    expect(run.progress.completed).toBe(contrary === "none" ? 2 : 1);
    expect(run.performance?.attempts).toBe(2);
    expect(run.performance?.target.reporting?.inputTokens.missing).toBe(
      contrary === "activity" ? 1 : 0,
    );
  },
);

it("distinguishes a halted registry waiter from an interrupted dispatch with unknown usage", async () => {
  const queue = queuedTargets();
  const { app, sessionId, runId } = await start(
    queue,
    { maxTotalTokens: 100 },
    { limits: { concurrency: 2 } },
    2,
  );
  try {
    await vi.waitFor(() => expect(queue.waiting).toHaveBeenCalledOnce());
    await app.execute("research.control", { sessionId, action: "halt" });
  } finally {
    queue.release();
  }
  await app.waitForIdle();
  await app.execute("research.control", { sessionId, action: "resume" });
  await app.waitForIdle();
  const run = await app.execute("runs.get", { runId });
  expect(run.performance?.target.reporting?.inputTokens.missing).toBe(1);
  expect(queue.dispatch).toHaveBeenCalledOnce();
  expect(
    (await app.execute("research.get", { sessionId })).session.stopReason,
  ).toMatch(/unavailable/);
});

it.each([0, 25])(
  "checks the %i ms left after saving the researcher input",
  async (remaining) => {
    const append = Database.prototype.append;
    vi.spyOn(Database.prototype, "append").mockImplementation(function (
      this: Database,
      event,
    ) {
      const saved = append.call(this, event);
      if (event.type === "research.turn.requested") {
        const session = this.researchBudget(event.sessionId!);
        vi.spyOn(Date, "now").mockReturnValue(
          Date.parse(session.createdAt) +
            session.configuration.maxDurationMs -
            remaining,
        );
      }
      return saved;
    });
    const researcher = vi.fn<RuntimePort["researcher"]>(async () => finish);
    const { session, app, runId } = await launch(
      { researcher },
      { maxDurationMs: 1000 },
    );
    if (remaining) {
      expect(researcher.mock.calls[0]?.[0].timeoutMs).toBe(remaining);
    } else {
      expect(researcher).not.toHaveBeenCalled();
      expect(session.stopReason).toBe("Research duration budget reached.");
      expect(session.researcherInvocations ?? 0).toBe(0);
      expect(
        (await app.execute("runs.get", { runId })).performance?.researcher
          .turns,
      ).toBe(0);
    }
  },
);

it.each(["pause", "halt"] as const)(
  "keeps a queued first researcher turn resumable on %s",
  async (action) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "research-queue-"));
    cleanup.push(() => rm(stateDirectory, { recursive: true, force: true }));
    const runtime = createRuntime({ stateDirectory });
    cleanup.push(() => runtime.close());
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      env: {},
      secrets: [],
      mcp: [],
    });
    let ready!: () => void;
    const queued = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatch = vi.fn();
    vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
      async (spec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        ready();
        await gate;
        spec.admissionSignal?.throwIfAborted();
        spec.signal?.throwIfAborted();
        spec.beforeAdmission?.();
        dispatch();
        return { ...supportedVersion, timedOut: true };
      },
    );
    const execute = vi.fn(async () => answer);
    const { app, sessionId } = await start(
      {
        execute,
        researcher: vi
          .fn<RuntimePort["researcher"]>(async () => finish)
          .mockImplementationOnce(runtime.researcher.bind(runtime)),
      },
      { researcher: { ...agent, harness: "claude" }, maxResearcherTurns: 1 },
    );
    await queued;
    await app.execute("research.control", { sessionId, action });
    release();
    await app.waitForIdle();
    expect(dispatch).not.toHaveBeenCalled();
    const view = await app.execute("research.get", { sessionId });
    expect(view.allowedActions).toContain("resume");
    expect(view.session.researcherInvocations ?? 0).toBe(0);
    await app.execute("research.control", { sessionId, action: "resume" });
    await app.waitForIdle();
    const { session } = await app.execute("research.get", { sessionId });
    expect(session.status).toBe("completed");
    expect(session.turns).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
  },
);

it.each(["setup", "queue", "queue timeout", "dispatched"])(
  "accounts for researcher expiry during runtime %s",
  async (stage) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "research-clock-"));
    cleanup.push(() => rm(stateDirectory, { recursive: true, force: true }));
    const runtime = createRuntime({ stateDirectory });
    cleanup.push(() => runtime.close());
    const expire = () =>
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
    const address = Server.prototype.address;
    vi.spyOn(Server.prototype, "address").mockImplementation(function (
      this: Server,
    ) {
      if (stage === "setup") expire();
      return address.call(this);
    });
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      env: {},
      secrets: [],
      mcp: [],
    });
    const dispatch = vi.fn();
    vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
      async (spec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        if (stage === "queue timeout") {
          expire();
          return { ...supportedVersion, timedOut: true };
        }
        if (stage === "queue") expire();
        spec.beforeAdmission?.();
        dispatch();
        if (stage === "dispatched") expire();
        return { ...supportedVersion, timedOut: true };
      },
    );
    const { app, runId, session } = await launch(
      { researcher: runtime.researcher.bind(runtime) },
      { maxDurationMs: 30000, researcher: { ...agent, harness: "claude" } },
    );
    const calls = stage === "dispatched" ? 1 : 0;
    expect(dispatch).toHaveBeenCalledTimes(calls);
    expect(session.researcherInvocations ?? 0).toBe(calls);
    expect(
      (await app.execute("runs.get", { runId })).performance?.researcher.turns,
    ).toBe(calls);
    if (calls) expect(session.status).toBe("failed");
    else expect(session.stopReason).toBe("Research duration budget reached.");
  },
);

it("checks settled target spending again when a queued original judge gets capacity", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "judge-queue-"));
  cleanup.push(() => rm(stateDirectory, { recursive: true, force: true }));
  const runtime = createRuntime({ stateDirectory });
  cleanup.push(() => runtime.close());
  vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
    env: {},
    secrets: [],
    mcp: [],
  });
  let finishTarget!: () => void;
  const queued = new Promise<void>((resolve) => {
    finishTarget = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dispatch = vi.fn();
  vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
    async (spec) => {
      if (spec.args[0] === "--version") return supportedVersion;
      finishTarget();
      await gate;
      spec.beforeAdmission?.();
      dispatch();
      return { ...supportedVersion, timedOut: true };
    },
  );
  const { app, sessionId, runId } = await start(
    {
      execute: async ({ question }) => {
        if (question.id === "q1") await queued;
        return answer;
      },
      judge: runtime.judge.bind(runtime),
    },
    { maxTotalTokens: 2 },
    {
      judge: { ...judge, agent: { ...agent, harness: "claude" } },
      limits: { concurrency: 2 },
    },
    2,
  );
  try {
    await vi.waitFor(async () => {
      const view = await app.execute("runs.get", { runId });
      expect(view.progress.completed).toBe(2);
    });
  } finally {
    release();
  }
  await app.waitForIdle();
  expect(dispatch).not.toHaveBeenCalled();
  expect(
    (await app.execute("research.get", { sessionId })).session.stopReason,
  ).toBe("Token budget reached.");
  const { attempts } = await app.execute("runs.get", { runId });
  for (const attempt of attempts) {
    const detail = await app.execute("runs.attempt", {
      runId,
      attemptId: attempt.id,
    });
    expect(detail.assessments[0]?.assessment).toMatchObject({
      judgeSkipped: true,
      judgeError: "Research budget: Token budget reached.",
    });
  }
});

it.each([usage, undefined])(
  "withholds the original judge when target spending blocks admission (%j)",
  async (targetUsage) => {
    const call = vi.fn(async () => ({ verdict: true, usage }));
    const { app, session, runId } = await launch(
      { execute: async () => ({ ...answer, usage: targetUsage }), judge: call },
      { maxTotalTokens: 1 },
      { judge },
    );
    expect(call).not.toHaveBeenCalled();
    expect(session.stopReason).toMatch(/Token/);
    const { attempts } = await app.execute("runs.get", { runId });
    const detail = await app.execute("runs.attempt", {
      runId,
      attemptId: attempts[0]!.id,
    });
    expect(detail.assessments[0]?.assessment.judgeError).toMatch(
      /Research budget/,
    );
  },
);

it.each(["llm", "jev"])(
  "allows concurrent %s judges to settle before treating missing usage as unknown",
  async (kind) => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const timeouts: number[] = [];
    async function assess(timeoutMs: number) {
      timeouts.push(timeoutMs);
      if (++calls === 1) {
        // Keep the first report pending through admission of the third target.
        const guard = setTimeout(release, 1000);
        await waiting;
        clearTimeout(guard);
      }
    }
    const { session } = await launch(
      {
        execute: async ({ question }) => {
          if (question.id === "q2") release();
          return answer;
        },
        judge: async ({ timeoutMs }) => {
          await assess(timeoutMs);
          return { verdict: true, usage };
        },
        classifier: {
          resolveConnection: async (connectionId) => ({
            connectionId,
            provider: "typesafe",
            settings: {},
            credentialFields: ["apiKey"],
          }),
          evaluate: async (input) => {
            input.onRequest({});
            await assess(input.timeoutMs);
            return {
              request: {},
              response: {},
              model: input.configuration.model,
              usage,
              checks: {
                answer: {
                  choice: "acceptable",
                  confidence: 1,
                  probabilities: { acceptable: 1, incorrect: 0 },
                },
              },
            };
          },
        },
      },
      { maxDurationMs: 30000, maxTotalTokens: 100 },
      {
        limits: { concurrency: 2 },
        ...(kind === "llm"
          ? { judge }
          : { jevJudge: { connectionId: "fixture" } }),
      },
      3,
    );
    expect(calls).toBe(3);
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(30000);
    expect(session.turns).toHaveLength(1);
  },
);

it("drains admitted siblings and records one budget stop when a capacity retry would exceed the limit", async () => {
  let started!: () => void;
  const second = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { app, runId, session } = await launch(
    {
      execute: async (input) => {
        if (input.question.id === "q0") {
          await second;
          throw Object.assign(new Error("Capacity"), {
            executionFailure: {
              category: "provider-capacity",
              transient: true,
              retrySafety: "not-started",
            },
          });
        }
        started();
        await new Promise((resolve) => setTimeout(resolve, 40));
        input.signal.throwIfAborted();
        return answer;
      },
    },
    { maxTargetInvocations: 2 },
    { limits: { concurrency: 2 } },
    2,
  );
  expect(session.stopReason).toMatch(/invocation budget/);
  const view = await app.execute("runs.get", { runId });
  expect(view.results.map((r) => r.status)).toEqual(["failed", "completed"]);
  expect(
    view.events.filter((e) => e.type === "run.budget.exhausted"),
  ).toHaveLength(1);
});

it("counts settled LLM usage and stops if the report is unavailable", async () => {
  for (const reported of [usage, undefined]) {
    const { session } = await launch(
      { judge: async () => ({ verdict: true, usage: reported }) },
      { maxTotalTokens: 2 },
      { judge },
    );
    expect(session.turns).toHaveLength(0);
    expect(session.stopReason).toMatch(
      reported ? /Token budget/ : /unavailable/,
    );
  }
});

it("checks default admission counts without fetching historical transcripts", async () => {
  const reads = vi.spyOn(Database.prototype, "list");
  const { session } = await launch({}, {}, {}, 3);
  expect(session.status).toBe("completed");
  expect(
    reads.mock.calls.filter(
      ([kind, query]) => kind === "attempt" && Array.isArray(query?.runId),
    ),
  ).toHaveLength(0);
});

it("pages evidence by attempt and audits gold reads by source and result without exposing answers", async () => {
  const { app, sessionId, runId } = await launch(
    {
      execute: async (input) => {
        if (input.question.id === "q0")
          for (let i = 0; i < 5000; i++)
            input.onEvent({ type: "tool.call", message: String(i) });
        return answer;
      },
      researcher: async (input) => {
        const { baselineRun } = JSON.parse(input.message);
        await input.readEvidence({
          runId: baselineRun.runId,
          includeGold: true,
        });
        return finish;
      },
    },
    {},
    {},
    2,
  );
  const { results } = await app.execute("runs.get", { runId });
  const firstResult = results[0]!.id,
    resultId = results[1]!.id;
  const read = (resultId: string, eventCursor?: number, includeGold = false) =>
    app.execute("research.evidence", {
      runId,
      sessionId,
      resultId,
      eventCursor,
      includeGold,
    }) as Promise<{
      results: Array<{
        attempts: Array<{
          events: Array<{ sequence: number; type: string }>;
          nextEventCursor?: number;
        }>;
      }>;
    }>;
  const late = await read(resultId);
  expect(late.results[0]!.attempts[0]!.events.map((e) => e.type)).toContain(
    "answer.completed",
  );
  expect(JSON.stringify(late)).not.toContain("PRIVATE_REFERENCE");
  expect(JSON.stringify(await read(resultId, undefined, true))).toContain(
    "PRIVATE_REFERENCE",
  );
  const first = (await read(firstResult)).results[0]!.attempts[0]!;
  expect(first.nextEventCursor).toBe(first.events.at(-1)?.sequence);
  const next = (await read(firstResult, first.nextEventCursor)).results[0]!
    .attempts[0]!;
  expect(next.events[0]!.sequence).toBeGreaterThan(first.nextEventCursor!);
  expect(next.events.some((e) => e.type.startsWith("evaluation."))).toBe(false);
  const { events } = await app.execute("research.get", { sessionId });
  const audit = events.filter((e) => e.type === "research.gold.retrieved");
  expect(audit.map((e) => e.data)).toMatchObject([
    { source: "researcher", turn: 1, resultId: null },
    { source: "operator", turn: null, resultId },
  ]);
  expect(JSON.stringify(audit)).not.toContain("PRIVATE_REFERENCE");
});

const openCodeSteps = [0.1, 0.7].map((cost, index) => ({
  id: String(index),
  tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost,
}));

it.each([
  [0, 0, null, /Token usage is unavailable/],
  [40, 20, 60, /Token budget reached/],
] as const)(
  "projects saved Codex counters %i/%i for reporting and admission without changing sealed evidence",
  async (inputTokens, outputTokens, expected, reason) => {
    const saved = {
      inputTokens,
      outputTokens,
      cachedInputTokens: 0,
      costUsd: 0.2,
    };
    const { app, dataDirectory, runId, session } = await launch(
      { execute: async () => ({ ...answer, usage: saved }) },
      { maxTotalTokens: 1 },
    );
    expect(session.stopReason).toMatch(reason);
    expect(session.turns).toHaveLength(0);
    await app.close();
    const reopened = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime({ normalizeRecordedUsage: HarnessUsage.replay }),
    });
    cleanup.push(() => reopened.close());
    const view = await reopened.execute("runs.get", { runId });
    expect(view.metrics?.tokens.total).toEqual({
      value: expected,
      coverage:
        expected === null
          ? { reported: 0, missing: 1, pending: 0 }
          : { reported: 1, missing: 0, pending: 0 },
    });
    expect(view.performance?.target.costUsd).toBe(0.2);
    expect(view.attempts[0]?.usage).toEqual(
      expected === null ? { costUsd: 0.2 } : saved,
    );
    const { attempt } = await reopened.execute("runs.attempt", {
      runId,
      attemptId: view.attempts[0]!.id,
    });
    expect(attempt.output?.usage).toEqual(saved);
  },
);

it("reports unavailable Codex tokens to the researcher without replaying target events", async () => {
  const reads = vi.spyOn(Database.prototype, "attemptUsageEvents");
  const { app, sessionId } = await launch(
    {
      execute: async () => ({
        ...answer,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0.2 },
      }),
      normalizeRecordedUsage: HarnessUsage.replay,
    },
    {},
  );
  const turn = await app.execute("research.turn", { sessionId, index: 0 });
  expect(JSON.parse(turn.input).baselineRun.tokens).toBeNull();
  expect(reads).not.toHaveBeenCalled();
});

const zeroReport = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  costUsd: 0.2,
};
it.each([
  ["judge", "completed"],
  ["judge", "failed"],
  ["researcher", "completed"],
  ["target", "failed"],
  ["target", "rejected"],
] as const)(
  "checks recorded Codex zero counters for %s (%s) without discarding separate cost",
  async (role, status) => {
    const rejected = status === "rejected";
    const { app, dataDirectory, sessionId, runId } = await launch(
      {
        execute: async (input) => {
          if (role !== "target") return answer;
          if (!rejected)
            input.onEvent({
              type: "usage",
              message: "Provider turn completed.",
              data: { input_tokens: 0, output_tokens: 0 },
            });
          throw Object.assign(new Error("No submission"), {
            code: rejected ? "rate_limit" : "answer_missing",
            executionFailure: {
              category: rejected ? "rate-limit" : "missing-answer",
              transient: false,
              retrySafety: rejected ? "not-started" : "unknown",
              usage: zeroReport,
            },
          });
        },
        judge: async () => {
          if (status === "failed")
            throw Object.assign(new Error("Invalid verdict"), {
              executionFailure: {
                category: "harness",
                transient: false,
                retrySafety: "unknown",
                usage: zeroReport,
              },
            });
          return { verdict: true, usage: zeroReport };
        },
        researcher: async () =>
          role === "researcher" ? { ...finish, usage: zeroReport } : finish,
      },
      { maxTotalTokens: 100 },
      role === "judge" ? { agent: { ...agent, harness: "claude" }, judge } : {},
    );
    const view = await app.execute("runs.get", { runId });
    expect(view.performance?.[role]).toMatchObject({
      inputTokens: rejected ? 0 : null,
      outputTokens: rejected ? 0 : null,
      cachedInputTokens: rejected ? 0 : null,
      costUsd: 0.2,
    });
    await app.close();
    const db = new Database(join(dataDirectory, "workspace.sqlite"));
    cleanup.push(async () => db.close());
    const reason = checkResearchBudget(
      db,
      new UsageProjection(db),
      db.researchBudget(sessionId),
    );
    if (rejected) expect(reason).toBeUndefined();
    else expect(reason).toMatch(/Token usage is unavailable/);
    if (role === "judge") {
      const [assessment] = db.list("assessment", { runId });
      expect(assessment?.judge?.usage ?? assessment?.judgeFailureUsage).toEqual(
        zeroReport,
      );
    }
  },
);

it("compares the exact cost of multiple OpenCode steps within one invocation", async () => {
  const steps = new HarnessUsage("opencode");
  for (const step of openCodeSteps) steps.add(step);
  const { session } = await launch(
    { execute: async () => ({ ...answer, usage: steps.value() }) },
    { maxCostUsd: 0.8 },
  );
  expect(steps.value()?.costUsd).toBe(0.8);
  expect(session.stopReason).toBe("Cost budget reached.");
  expect(session.turns).toHaveLength(0);
});

it.each([
  [{ maxTotalTokens: 97 }, "Token budget reached."],
  [{ maxCostUsd: 0.000004074 }, "Cost budget reached."],
  [{ maxTotalTokens: 98 }, undefined],
] as const)(
  "charges the settled Jev attempt once during and after retry under %j",
  async (config, reason) => {
    const transport = new JevClassifier({
      freeze: async (binding) => binding,
      credentials: async () => ({ apiKey: "test-fixture" }),
      redactionSecrets: async () => [],
    });
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      const first = ++calls === 1;
      return Response.json(
        {
          model: "jev-1.13.0",
          usage: { input_tokens: first ? 97 : 0, output_tokens: 0 },
          answers: {
            answer: {
              type: "choice",
              choice: "acceptable",
              confidence: 1,
              probabilities: { acceptable: 1, incorrect: 0 },
            },
          },
        },
        { status: first ? 429 : 200 },
      );
    });
    let ready!: () => void;
    const checkpoint = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const targets: string[] = [];
    const { session, app, runId } = await launch(
      {
        execute: async ({ question }) => {
          targets.push(question.id);
          if (question.id === "q1") {
            // Release the sibling even if a failed first request never retries.
            const guard = setTimeout(ready, 2000);
            await checkpoint;
            clearTimeout(guard);
          }
          return {
            ...answer,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          };
        },
        classifier: {
          resolveConnection: (id) => transport.resolveConnection(id),
          evaluate: (input) =>
            transport.evaluate({
              ...input,
              onRetry(progress) {
                input.onRetry!(progress);
                ready();
              },
            }),
        },
      },
      config,
      {
        // This test needs a genuine zero-token target to isolate Jev spend.
        agent: { ...agent, harness: "claude" },
        limits: { concurrency: 2 },
        jevJudge: { connectionId: "fixture" },
      },
      3,
    );
    const { jevAssessments } = await app.execute("runs.get", { runId });
    expect(calls).toBe(reason ? 1 : 4);
    expect(targets).toHaveLength(reason ? 2 : 3);
    expect(jevAssessments[0]?.usage).toMatchObject({
      inputTokens: 97,
      costUsd: 0.000004074,
    });
    if (reason) {
      expect(session.stopReason).toBe(reason);
      expect(jevAssessments[0]?.error?.code).toBe("budget_exhausted");
    } else expect(session.turns).toHaveLength(1);
  },
);

it.each([
  [5, 0.1 + 0.7, 2, 0.8, 1],
  [5, undefined, 2, undefined, 1],
  [5, 0.75, 2, 0.75, 2],
  [5, 0.1 + 0.7, 3, 0.1 + 0.7, 2],
  [6, 0.1 + 0.7, 2, 0.1 + 0.7, 2],
] as const)(
  "reconciles only corroborated historical OpenCode charges after restart (v%i, $%s, %i tokens)",
  async (version, costUsd, inputTokens, expected, calls) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "research-charge-"));
    cleanup.push(() => rm(dataDirectory, { recursive: true, force: true }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn<RuntimePort["execute"]>(async (input) => {
      await gate;
      for (const data of [...openCodeSteps, openCodeSteps[1]!])
        input.onEvent({ type: "usage", message: "Usage", data });
      return {
        ...answer,
        usage: { inputTokens, outputTokens: 0, cachedInputTokens: 0, costUsd },
      };
    });
    const replay = vi.fn(HarnessUsage.replay);
    const runtime = fixtureRuntime({
      execute,
      normalizeRecordedUsage: replay,
      researcher: async () => finish,
    });
    const open = () => createApplication({ dataDirectory, runtime });
    let app = await open();
    cleanup.push(() => app.close());
    const bank = await app.execute<"banks.create">("banks.create", {
      name: "Historical",
      questions: ["a", "b"].map((id) => ({ id, text: id, expected: 42 })),
    });
    const { session } = await app.execute<"research.launch">(
      "research.launch",
      {
        baseline: {
          bankRevisionId: bank.id,
          agent: { ...agent, harness: "opencode" },
          limits: { concurrency: 1 },
        },
        researcher: agent,
        objective: "Recover",
        maxCostUsd: 0.8,
      },
    );
    const sessionId = session.id,
      runId = session.baselineRunId;
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      await app.execute("research.control", { sessionId, action: "pause" });
    } finally {
      release();
    }
    await app.waitForIdle();
    await app.close();
    const catalog = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
    try {
      catalog.exec("PRAGMA user_version=" + version);
    } finally {
      catalog.close();
    }
    app = await open();
    await app.execute("research.control", { sessionId, action: "resume" });
    await app.waitForIdle();
    const { attempts, performance } = await app.execute<"runs.get">(
      "runs.get",
      { runId },
    );
    expect(execute).toHaveBeenCalledTimes(calls);
    expect(attempts[0]?.usage?.costUsd).toBe(expected);
    expect(replay).toHaveBeenCalledTimes(
      version === 5 && costUsd !== undefined ? 1 : 0,
    );
    if (calls === 1) expect(performance?.target.costUsd).toBe(expected ?? null);
    const { attempt } = await app.execute<"runs.attempt">("runs.attempt", {
      runId,
      attemptId: attempts[0]!.id,
    });
    expect(attempt.output?.usage?.costUsd).toBe(costUsd);
  },
);

it("admits one token below a large ceiling before and after caching older OpenCode attempts", async () => {
  const researcher = vi.fn(async () => ({
    ...finish,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  }));
  const { app, dataDirectory, session } = await launch(
    {
      execute: async ({ question }) => ({
        ...answer,
        usage: {
          ...usage,
          inputTokens:
            question.id === "q0"
              ? 5_000_000_000_000_000
              : 4_999_999_999_999_999,
        },
      }),
      researcher,
    },
    {
      maxCostUsd: 1,
      maxTotalTokens: 10_000_000_000_000_000,
      researcher: { ...agent, harness: "opencode" },
    },
    { agent: { ...agent, harness: "opencode" }, limits: { concurrency: 1 } },
    2,
  );
  await app.close();
  const path = join(dataDirectory, "workspace.sqlite");
  const raw = new DatabaseSync(path);
  try {
    raw.exec("PRAGMA user_version=5");
  } finally {
    raw.close();
  }
  const db = new Database(path);
  cleanup.push(async () => db.close());
  const projection = new UsageProjection(db, HarnessUsage.replay);
  expect(db.legacyOpenCodeAttempts(session.runIds).size).toBe(2);
  const admit = () => checkResearchBudget(db, projection, session);
  expect(admit()).toBeUndefined();
  expect(admit()).toBeUndefined();
  expect(researcher).toHaveBeenCalledOnce();
});

it("reuses the exact historical subtotal beyond the detail cache and counts later attempts once", async () => {
  const zero = {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    cachedInputTokens: 0,
  };
  const { app, dataDirectory, session, runId } = await launch(
    {
      execute: async () => ({ ...answer, usage: zero }),
      researcher: async () => ({ ...finish, usage: zero }),
    },
    {
      maxTargetInvocations: 5000,
      researcher: { ...agent, harness: "opencode" },
    },
    { agent: { ...agent, harness: "opencode" } },
  );
  await app.close();
  const path = join(dataDirectory, "workspace.sqlite");
  const old = new Database(path);
  const attempt = {
    runId,
    startedAt: session.createdAt,
    resultId: "result",
    number: 1,
    output: {
      ...answer,
      usage: { ...zero, inputTokens: 2, costUsd: 0.1 + 0.7 },
    },
  };
  try {
    old.transaction(() => {
      for (let i = 0; i < 1001; i++) {
        const id = "legacy-" + i;
        old.insert("attempt", { ...attempt, id, status: "completed" });
        for (const data of openCodeSteps)
          old.append({
            type: "usage",
            message: "Usage",
            runId,
            attemptId: id,
            data,
          });
      }
      old.insert("attempt", {
        ...attempt,
        id: "pending",
        status: "running",
        output: undefined,
      });
    });
  } finally {
    old.close();
  }
  const raw = new DatabaseSync(path);
  try {
    raw.exec("PRAGMA user_version=5");
  } finally {
    raw.close();
  }
  const db = new Database(path);
  cleanup.push(async () => db.close());
  const replay = vi.fn(HarnessUsage.replay);
  const projection = new UsageProjection(db, replay);
  const admit = (
    maxCostUsd: number,
    maxTotalTokens = 10000,
    maxTargetInvocations = 5000,
  ) =>
    checkResearchBudget(
      db,
      projection,
      {
        ...session,
        configuration: {
          ...session.configuration,
          maxCostUsd,
          maxTotalTokens,
          maxTargetInvocations,
        },
      },
      1,
    );
  expect(admit(800.8)).toBe("Cost budget reached.");
  expect(admit(800.81)).toBeUndefined();
  db.update("attempt", {
    ...attempt,
    id: "pending",
    status: "completed",
    output: answer,
  });
  expect(admit(800.81)).toBe("Cost budget reached.");
  replay.mockClear();
  expect(admit(800.82)).toBeUndefined();
  expect(admit(800.82, 2003)).toBe("Token budget reached.");
  expect(admit(800.82, 2004, 1003)).toBe("Target invocation budget reached.");
  db.insert("attempt", {
    ...attempt,
    id: "current",
    status: "completed",
    output: answer,
  });
  expect(admit(800.82)).toBe("Cost budget reached.");
  expect(admit(800.83, 2005, 1005)).toBeUndefined();
  expect(replay).not.toHaveBeenCalled();
  const run = db.require("run", runId);
  projection.attempts(run);
  replay.mockClear();
  projection.attempts(run);
  // Four out of 1,004 attempts fall outside the bounded detail cache.
  expect(replay).toHaveBeenCalledTimes(4);
});

it("reports the same target cost that stopped the session across multiple answers", async () => {
  const { app, session, runId } = await launch(
    {
      execute: async ({ question }) => ({
        ...answer,
        usage: { ...usage, costUsd: question.id === "q0" ? 0.1 : 0.7 },
      }),
    },
    { maxCostUsd: 0.8 },
    {},
    2,
  );
  expect(session.stopReason).toBe("Cost budget reached.");
  const view = await app.execute("runs.get", { runId });
  expect(view.performance?.target.costUsd).toBe(0.8);
  expect(view.performance?.target.reporting?.costUsd).toEqual({
    reported: 2,
    missing: 0,
    pending: 0,
  });
});

it.each(["initialize", "tools/list", "cleanup failure"])(
  "withdraws Bedrock evidence setup on Pause during %s",
  async (stage) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "bedrock-setup-"));
    cleanup.push(() => rm(stateDirectory, { force: true, recursive: true }));
    const runtime = createRuntime({ stateDirectory });
    cleanup.push(() => runtime.close());
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      env: { AWS_BEARER_TOKEN_BEDROCK: "fixture-token" },
      secrets: [],
      mcp: [],
    });
    const release = vi.fn();
    const waiting = vi.fn<(signal: AbortSignal) => void>();
    let finishSetup!: () => void;
    const setup = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    vi.spyOn(ProcessSupervisor.prototype, "reserve").mockResolvedValue({
      release,
      async run(spec) {
        if (stage === "tools/list")
          spec.onLine!(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
              },
            }),
            (line) => {
              if (line.includes("tools/list")) waiting(spec.signal!);
            },
          );
        else waiting(spec.signal!);
        await setup;
        const interrupted = spec.signal!.aborted;
        if (stage === "cleanup failure")
          throw Object.assign(new Error("Cleanup failed"), {
            code: "cleanup_failed",
          });
        return {
          ...supportedVersion,
          interrupted,
          timedOut: !interrupted,
          exitCode: null,
        };
      },
    });
    const researcher = vi
      .fn<RuntimePort["researcher"]>(async () => finish)
      .mockImplementationOnce(runtime.researcher.bind(runtime));
    const { app, sessionId, dataDirectory } = await start(
      { researcher },
      {
        researcher: {
          ...agent,
          harness: "bedrock",
          connections: [
            {
              provider: "amazon-bedrock",
              connectionId: "fixture",
              settings: { region: "us-east-1", baseUrl: "http://127.0.0.1:1" },
              credentialFields: ["apiKey"],
            },
          ],
        },
        maxResearcherTurns: 1,
      },
    );
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      await app.execute("research.control", { sessionId, action: "pause" });
      expect(waiting.mock.calls[0]![0].aborted).toBe(true);
      expect(release).not.toHaveBeenCalled();
    } finally {
      finishSetup();
    }
    await app.waitForIdle();
    const { session } = await app.execute("research.get", { sessionId });
    expect(release).toHaveBeenCalledOnce();
    if (stage === "cleanup failure") {
      expect(session.error).toMatch(/cleanup could not be confirmed/);
      return;
    }
    expect(session.status).toBe("paused");
    expect(session.researcherInvocations ?? 0).toBe(0);
    expect(session.turns).toHaveLength(0);
    const saved = new DatabaseSync(join(dataDirectory, "workspace.sqlite"), {
      readOnly: true,
    });
    try {
      expect(
        saved
          .prepare(
            "SELECT json_type(value, '$.pendingTurn') AS pending FROM records WHERE kind='research' AND id=?",
          )
          .get(sessionId),
      ).toEqual({ pending: null });
    } finally {
      saved.close();
    }
    await app.execute("research.control", { sessionId, action: "resume" });
    await app.waitForIdle();
    expect(
      (await app.execute("research.get", { sessionId })).session,
    ).toMatchObject({
      status: "completed",
      researcherInvocations: 1,
    });
  },
);

it.each([
  "catalog",
  "catalog cleanup failure",
  "version",
  "session lookup",
] as const)(
  "withdraws researcher setup on Pause during %s without hiding cleanup failure",
  async (stage) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "research-setup-"));
    cleanup.push(() => rm(stateDirectory, { force: true, recursive: true }));
    const runtime = createRuntime({ stateDirectory });
    cleanup.push(() => runtime.close());
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      env: {},
      secrets: [],
      mcp: [],
    });
    const lookup = stage === "session lookup";
    const catalog = stage.startsWith("catalog");
    const cleanupFailure = stage === "catalog cleanup failure";
    const commands: string[] = [];
    const dispatch = vi.fn();
    vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
      async (spec) => {
        if (lookup && spec.args[0] === "--version") return supportedVersion;
        if (
          !spec.args.includes("--version") &&
          !spec.args.includes("--bundled") &&
          !spec.args.includes("session.get")
        ) {
          dispatch();
          return { ...supportedVersion, timedOut: true };
        }
        commands.push(spec.args[0]!);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          spec.signal!.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (cleanupFailure && spec.args[0] === "debug") {
          await new Promise((resolve) => setImmediate(resolve));
          throw Object.assign(new Error("Setup cleanup failed"), {
            code: "cleanup_failed",
          });
        }
        if (cleanupFailure) spec.signal!.throwIfAborted();
        return { ...supportedVersion, interrupted: true, exitCode: null };
      },
    );
    const researcher = vi.fn<RuntimePort["researcher"]>(async () => finish);
    if (lookup)
      researcher.mockResolvedValueOnce({ ...finish, control: "continue" });
    researcher.mockImplementationOnce(runtime.researcher.bind(runtime));
    const execute = vi.fn(async () => answer);
    const { app, sessionId } = await start(
      { researcher, execute },
      {
        researcher: {
          ...agent,
          harness: catalog ? "codex" : lookup ? "opencode" : "claude",
        },
        maxResearcherTurns: lookup ? 2 : 1,
      },
      { agent: { ...agent, harness: "claude" } },
    );
    await vi.waitFor(() => expect(commands).toHaveLength(catalog ? 2 : 1));
    await app.execute("research.control", { sessionId, action: "pause" });
    await app.waitForIdle();
    const { session } = await app.execute("research.get", { sessionId });
    expect(dispatch).not.toHaveBeenCalled();
    if (cleanupFailure) {
      expect(session.error).toMatch(/cleanup failed/);
      return;
    }
    expect(session.status).toBe("paused");
    expect(session.researcherInvocations ?? 0).toBe(lookup ? 1 : 0);
    await app.execute("research.control", { sessionId, action: "resume" });
    await app.waitForIdle();
    expect(
      (await app.execute("research.get", { sessionId })).session.status,
    ).toBe("completed");
    expect(execute).toHaveBeenCalledOnce();
  },
);

it.each([true, false])(
  "reports exact cumulative Claude costs across turns with a candidate (%s)",
  async (candidate) => {
    let turn = 0;
    const { session, runId, app } = await launch(
      {
        execute: async () => ({ ...answer, usage: { ...usage, costUsd: 0 } }),
        researcher: async () => ({
          ...finish,
          control: "continue",
          ...(candidate && !turn
            ? { proposal: { ...agent, systemPrompt: "new prompt" } }
            : {}),
          usage: {
            inputTokens: 5,
            outputTokens: 2,
            costUsd: ++turn === 1 ? 0.01 : 0.03,
          },
          usageScope: "turn",
        }),
      },
      {
        researcher: { ...agent, harness: "claude" },
        maxCostUsd: 0.03,
        maxResearcherTurns: 3,
      },
    );
    expect(session.stopReason).toBe("Cost budget reached.");
    expect(turn).toBe(2);
    expect(
      (await app.execute("runs.get", { runId })).performance?.researcher,
    ).toMatchObject({
      costUsd: candidate ? 0.01 : 0.03,
      inputTokens: candidate ? 5 : 10,
      outputTokens: candidate ? 2 : 4,
    });
    if (candidate)
      expect(
        (await app.execute("runs.get", { runId: session.currentRunId }))
          .performance?.researcher,
      ).toMatchObject({
        costUsd: 0.02,
        inputTokens: 5,
        outputTokens: 2,
      });
  },
);

it("rounds the cumulative researcher subtotal only after adding turn differences", async () => {
  const costs = [2.1e-17, 0.10000000000000003];
  const { app, runId } = await launch(
    {
      researcher: async () => ({
        ...finish,
        control: "continue",
        usage: { ...usage, costUsd: costs.shift() },
      }),
    },
    { researcher: { ...agent, harness: "claude" }, maxResearcherTurns: 2 },
  );
  expect(
    (await app.execute("runs.get", { runId })).performance?.researcher.costUsd,
  ).toBe(0.10000000000000003);
});
