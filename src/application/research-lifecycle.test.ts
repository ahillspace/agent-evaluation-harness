import { agentSchema } from "../contracts.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, afterEach, vi } from "vitest";
import { EvaluationService } from "./evaluations.js";
import {
  fixtureRuntime,
  fixtureAgent as agent,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";
import type {
  RuntimePort,
  ResearchTurn,
  CommandInput,
  Control,
} from "../contracts.js";
import { validateModelSettings } from "../contracts/model-settings.js";
import { Database } from "../storage/database.js";

const stop: ResearchTurn = {
  conversationId: "fixture",
  message: "Done",
  control: "stop",
  disposition: "keep",
  reason: "Finished",
};
const next: ResearchTurn = {
  ...stop,
  control: "continue",
  proposal: { ...agent, systemPrompt: "Candidate" },
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function fixture(overrides: Partial<RuntimePort>) {
  const directory = await mkdtemp(join(tmpdir(), "research-lifecycle-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const runtime = fixtureRuntime({
    researcher: async () => stop,
    ...overrides,
  });
  const open = () => createApplication({ dataDirectory: directory, runtime });
  let app = await open();
  cleanup.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q", text: "Question", expected: 42 }],
  });
  const baseline = { bankRevisionId: bank.id, agent };
  const launch = async (
    options: Partial<CommandInput<"research.launch">> = {},
  ) =>
    (
      await app.execute<"research.launch">("research.launch", {
        baseline,
        researcher: agent,
        objective: "Improve",
        maxCandidates: 1,
        ...options,
      })
    ).session;
  return {
    get app() {
      return app;
    },
    directory,
    runtime,
    baseline,
    launch,
    async restart() {
      await app.close();
      app = await open();
    },
    async settled(sessionId: string) {
      await app.waitForIdle();
      return (await app.execute("research.get", { sessionId })).session;
    },
    control: (sessionId: string, action: Control) =>
      app.execute("research.control", { sessionId, action }),
    run: (runId: string) => app.execute("runs.get", { runId }),
  };
}
it("publishes no research session or replay key before the baseline is validated", async () => {
  const gate = signal(),
    ready = signal();
  const runtime = fixtureRuntime();
  let reject = true;
  const f = await fixture({
    async resolveTarget(target) {
      if (reject) {
        ready.resolve();
        await gate.promise;
        throw new Error("Unavailable");
      }
      return runtime.resolveTarget(target);
    },
  });
  const options = { idempotencyKey: "same-key" };
  const first = f.launch(options);
  await ready.promise;
  const view = await f.app.execute("workspace.get", {});
  gate.resolve();
  await expect(first).rejects.toThrow("Unavailable");
  expect(view.researchSessions).toEqual([]);
  reject = false;
  const [a, b] = await Promise.all([f.launch(options), f.launch(options)]);
  expect(a.id).toBe(b.id);
  expect(a.currentRunId).toBeTruthy();
  expect((await f.settled(a.id)).status).toBe("completed");
  expect((await f.app.execute("workspace.get", {})).totalRuns).toBe(1);
});
it.each(["cancel", "pause", "halt"] as const)(
  "honors %s while preparing a candidate",
  async (action) => {
    const gate = signal(),
      ready = signal();
    const runtime = fixtureRuntime();
    let targets = 0,
      turns = 0;
    const f = await fixture({
      async resolveTarget(target) {
        if (
          target.kind === "managed" &&
          target.agent.systemPrompt === "Candidate"
        ) {
          ready.resolve();
          await gate.promise;
        }
        return runtime.resolveTarget(target);
      },
      async execute() {
        targets++;
        return { answer: 42, text: "42" };
      },
      async researcher() {
        return ++turns === 1 ? next : stop;
      },
    });
    const { id } = await f.launch();
    await ready.promise;
    await f.control(id, action);
    gate.resolve();
    const s = await f.settled(id);
    expect(s.status).toBe(
      { pause: "paused", cancel: "cancelled", halt: "halted" }[action],
    );
    expect(s.runIds).toHaveLength(1);
    expect(targets).toBe(1);
    if (action !== "cancel") {
      await f.control(id, "resume");
      expect((await f.settled(id)).status).toBe("completed");
      expect(targets).toBe(2);
      expect(turns).toBe(2);
    }
  },
);
it("compares candidate settings after applying runtime defaults", async () => {
  let turns = 0;
  const f = await fixture({
    async resolveAgent(a) {
      return {
        ...a,
        settings: {
          ...validateModelSettings(a.harness, a.settings),
          authSource: "local",
        },
      };
    },
    async researcher() {
      return ++turns === 1 ? { ...next, proposal: agent } : stop;
    },
  });
  const s = await f.settled((await f.launch()).id);
  expect(s.runIds).toHaveLength(1);
  expect(turns).toBe(2);
});
it("finishes a saved stop decision on resume without asking twice", async () => {
  const gate = signal(),
    ready = signal();
  let calls = 0;
  const f = await fixture({
    async researcher() {
      calls++;
      ready.resolve();
      await gate.promise;
      return stop;
    },
  });
  const { id } = await f.launch();
  await ready.promise;
  await f.control(id, "pause");
  gate.resolve();
  expect((await f.settled(id)).status).toBe("paused");
  await f.restart();
  await f.control(id, "resume");
  expect((await f.settled(id)).stopReason).toBe(stop.reason);
  expect(calls).toBe(1);
});
it.each([
  { reply: stop, allowed: true, calls: 1 },
  { reply: stop, allowed: false, calls: 2 },
  {
    reply: { ...stop, stopCategory: "blocked" as const },
    allowed: false,
    calls: 1,
  },
  {
    reply: { ...stop, stopCategory: "blocked" as const, reason: " " },
    allowed: false,
    calls: 2,
  },
  {
    reply: { ...stop, control: undefined, decision: "stop" as const },
    allowed: true,
    calls: 1,
  },
  {
    reply: { ...stop, control: undefined, decision: "keep" as const },
    allowed: true,
    calls: 2,
  },
])(
  "applies the frozen stop policy to older paused decisions %#",
  async ({ reply, allowed, calls }) => {
    const gate = signal(),
      ready = signal();
    let turns = 0;
    const f = await fixture({
      async researcher() {
        if (++turns > 1)
          return { ...stop, stopCategory: "blocked", reason: "New reply" };
        ready.resolve();
        await gate.promise;
        return reply;
      },
    });
    const { id } = await f.launch({ allowResearcherStop: allowed });
    await ready.promise;
    await f.control(id, "pause");
    gate.resolve();
    expect((await f.settled(id)).status).toBe("paused");
    await f.app.close();
    const db = new Database(join(f.directory, "workspace.sqlite"));
    const session = db.require("research", id);
    const { input, output, createdAt } = session.turns[0]!;
    const legacy = { input, output, createdAt };
    try {
      db.update("research", { ...session, turns: [legacy] });
    } finally {
      db.close();
    }
    await f.restart();
    await f.control(id, "resume");
    const final = await f.settled(id);
    expect(final.stopReason).toBe(calls === 1 ? stop.reason : "New reply");
    expect(turns).toBe(calls);
    expect(
      await f.app.execute("research.turn", { sessionId: id, index: 0 }),
    ).toEqual(legacy);
  },
);
it.each([
  "Authentication failed",
  "Research budget: Target invocation budget reached.",
])(
  "keeps halted child controls and resumes only unfinished work after %s",
  async (message) => {
    let calls = 0;
    const f = await fixture({
      async execute() {
        if (!calls++)
          throw Object.assign(new Error(message), {
            code: "target_failure",
            executionFailure: {
              category: "authentication",
              transient: false,
              retrySafety: "not-started",
            },
          });
        return { answer: 42, text: "42" };
      },
    });
    const { id, baselineRunId } = await f.launch({
      baseline: { ...f.baseline, repetitions: 2, limits: { concurrency: 1 } },
    });
    expect(await f.settled(id)).toMatchObject({
      status: "halted",
      error: message,
    });
    expect((await f.run(baselineRunId)).allowedActions).toContain("resume");
    await f.app.execute("runs.control", {
      runId: baselineRunId,
      action: "resume",
    });
    const final = await f.settled(id);
    expect(final.status).toBe("completed");
    expect(final.error).toBeUndefined();
    expect(calls).toBe(2);
  },
);
function capacityRejection() {
  return Object.assign(new Error("Capacity"), {
    executionFailure: {
      category: "provider-capacity",
      transient: true,
      retrySafety: "not-started",
    },
  });
}

it.each(["recovers", "keeps rejecting"])(
  "counts only dispatched attempts after two queued pauses when capacity %s",
  async (behavior) => {
    const waits = [signal(), signal()];
    let queued = 0,
      calls = 0;
    const f = await fixture({
      async execute({ admissionSignal, beforeAdmission, onEvent }) {
        const wait = waits[queued++];
        if (wait) {
          onEvent({ type: "target.waiting", message: "Queued" });
          wait.resolve();
          await new Promise<void>((resolve) =>
            admissionSignal!.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          admissionSignal!.throwIfAborted();
        }
        beforeAdmission?.();
        if (++calls < 3 || behavior === "keeps rejecting")
          throw capacityRejection();
        return { answer: 42, text: "42" };
      },
    });
    const { id, baselineRunId } = await f.launch({ maxTargetInvocations: 6 });
    for (const wait of waits) {
      await wait.promise;
      await f.control(id, "pause");
      expect((await f.settled(id)).status).toBe("paused");
      await f.control(id, "resume");
    }
    expect((await f.settled(id)).status).toBe("completed");
    const run = await f.run(baselineRunId);
    expect(calls).toBe(3);
    expect(run.results[0]?.status).toBe(
      behavior === "recovers" ? "completed" : "failed",
    );
    expect(run.performance).toMatchObject({ attempts: 3, retries: 2 });
    expect(run.attempts.map((a) => a.number)).toEqual([1, 2, 3, 4, 5]);
    for (const [index, minimum] of [
      [2, 500],
      [3, 1000],
    ] as const) {
      const attemptId = run.attempts[index]!.id;
      const detail = await f.app.execute("runs.attempt", {
        runId: baselineRunId,
        attemptId,
      });
      const retry = detail.events.find(
        (e) => e.type === "question.retry.waiting",
      );
      expect(retry).toMatchObject({
        attemptId,
        data: { nextAttempt: index + 2 },
      });
      const { delayMs } = retry!.data as { delayMs: number };
      expect(delayMs).toBeGreaterThanOrEqual(minimum);
      expect(delayMs).toBeLessThanOrEqual(minimum * 2);
    }
  },
);
it.each(["rejected", "completed"])(
  "resumes a %s target at the invocation ceiling after Pause and restart",
  async (result) => {
    const ready = signal(),
      gate = signal();
    const researcher = vi.fn(async () => stop);
    const execute = vi.fn(async () => {
      ready.resolve();
      await gate.promise;
      if (result === "rejected") throw capacityRejection();
      return { answer: 42, text: "42" };
    });
    const f = await fixture({ researcher, execute });
    const { id, baselineRunId } = await f.launch({ maxTargetInvocations: 1 });
    await ready.promise;
    await f.control(id, "pause");
    gate.resolve();
    expect((await f.settled(id)).status).toBe("paused");
    const paused = await f.run(baselineRunId);
    const rejected = result === "rejected";
    expect(paused.results[0]?.status).toBe(
      rejected ? "interrupted" : "completed",
    );
    expect(
      paused.events.filter((e) => e.type === "question.retry.waiting"),
    ).toHaveLength(rejected ? 1 : 0);
    await f.restart();
    await f.control(id, "resume");
    const final = await f.settled(id);
    expect(final.stopReason).toBe(
      rejected ? "Target invocation budget reached." : stop.reason,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(researcher).toHaveBeenCalledTimes(rejected ? 0 : 1);
    const { events } = await f.run(baselineRunId);
    expect(
      events.filter((e) => e.type === "run.budget.exhausted"),
    ).toHaveLength(rejected ? 1 : 0);
  },
);
it("resumes a saved child budget halt without reopening admission", async () => {
  const researcher = vi.fn(async () => stop);
  const f = await fixture({
    researcher,
    async execute() {
      throw capacityRejection();
    },
  });
  const { id, baselineRunId } = await f.launch({ maxTargetInvocations: 1 });
  const reason = "Target invocation budget reached.";
  expect((await f.settled(id)).stopReason).toBe(reason);
  await f.app.close();
  // Restore the interval after the child halted and before the parent finished.
  const db = new Database(join(f.directory, "workspace.sqlite"));
  try {
    db.update("research", {
      ...db.require("research", id),
      status: "running",
      phase: "baseline",
      stopReason: undefined,
    });
  } finally {
    db.close();
  }
  await f.restart();
  await f.control(id, "resume");
  expect((await f.settled(id)).stopReason).toBe(reason);
  expect(researcher).not.toHaveBeenCalled();
  const { events } = await f.run(baselineRunId);
  expect(events.filter((e) => e.type === "run.started")).toHaveLength(1);
});
it.each([
  {
    label: "forbidden mutation",
    reply: { ...next, proposal: { ...agent, model: "other" } },
    error: /model/,
  },
  {
    label: "no decision",
    reply: { conversationId: "fixture", message: "" },
    error: /decision/,
  },
])(
  "records a received turn with $label before failing",
  async ({ reply, error }) => {
    const usage = { inputTokens: 321, outputTokens: 12 };
    const f = await fixture({
      async researcher() {
        return { ...reply, usage };
      },
    });
    const { id, baselineRunId } = await f.launch();
    const session = await f.settled(id);
    expect(session.status).toBe("failed");
    expect(session.error).toMatch(error);
    expect(session.runIds).toEqual([baselineRunId]);
    expect(session.turns).toHaveLength(1);
    expect(
      await f.app.execute("research.turn", { sessionId: id, index: 0 }),
    ).toMatchObject({
      output: { ...reply, usage },
      outcome: { rejection: session.error },
    });
    expect((await f.run(baselineRunId)).performance?.researcher).toMatchObject({
      inputTokens: 321,
      outputTokens: 12,
      reporting: { inputTokens: { pending: 0, missing: 0 } },
    });
  },
);
it.each([false, true])(
  "sends saved stop guidance only when early stopping is enabled (%s)",
  async (allowResearcherStop) => {
    const stopGuidance = "Stop after baseline";
    const messages: string[] = [];
    const f = await fixture({
      async researcher(input) {
        messages.push(input.message);
        return { ...stop, stopCategory: "blocked" };
      },
    });
    const { id } = await f.launch({ allowResearcherStop, stopGuidance });
    const session = await f.settled(id);
    expect(session.configuration.stopGuidance).toBe(stopGuidance);
    expect(JSON.parse(messages[0]!).stopping).toMatchObject({
      allowed: allowResearcherStop,
      guidance: allowResearcherStop ? stopGuidance : "",
    });
  },
);
it("records policy outcomes separately from requested keep and stop, and supplies target metrics", async () => {
  let calls = 0,
    turns = 0;
  const inputs: Record<string, unknown>[] = [];
  const f = await fixture({
    async execute() {
      return ++calls === 1
        ? { answer: 42, text: "42", usage: { inputTokens: 8, outputTokens: 4 } }
        : { answer: 0, text: "0" };
    },
    async researcher(input) {
      inputs.push(JSON.parse(input.message));
      return ++turns === 2 ? next : stop;
    },
  });
  const s = await f.settled(
    (
      await f.launch({
        allowResearcherStop: false,
        objectiveMetrics: [{ metric: "tokens", direction: "minimize" }],
      })
    ).id,
  );
  expect(s.bestRunId).toBe(s.baselineRunId);
  expect(s.turns[0]?.outcome).toMatchObject({
    runId: s.baselineRunId,
    control: "continue",
  });
  expect(s.turns[2]?.outcome).toMatchObject({
    runId: s.currentRunId,
    acceptedKeep: false,
    control: "stop",
    reason: "Candidate budget reached.",
  });
  expect(inputs[0]?.baselineRun).toMatchObject({
    tokens: 12,
    durationMs: expect.any(Number),
  });
  expect(inputs[2]?.completedRun).toMatchObject({
    tokens: null,
    durationMs: expect.any(Number),
  });
});
it.each([true, false])(
  "checks a saved proposal against audited answers after restart (copied = %s)",
  async (copied) => {
    const ready = signal(),
      gate = signal();
    const resolveTarget = vi.fn(fixtureRuntime().resolveTarget);
    const f = await fixture({
      resolveTarget,
      async researcher(input) {
        if (input.conversationId) return stop;
        await input.readEvidence({
          runId: JSON.parse(input.message).baselineRun.runId,
          includeGold: true,
        });
        ready.resolve();
        await gate.promise;
        return next;
      },
    });
    const bank = await f.app.execute("banks.create", {
      name: "Regional",
      questions: [{ id: "q", text: "Name?", expected: "Synthetic Lilac 324" }],
    });
    const { id, baselineRunId } = await f.launch({
      baseline: { agent, bankRevisionId: bank.id },
    });
    await ready.promise;
    await f.control(id, "pause");
    gate.resolve();
    expect((await f.settled(id)).status).toBe("paused");
    await f.app.close();
    // Earlier versions could queue a copy while Pause drained the turn.
    if (copied) {
      const db = new Database(join(f.directory, "workspace.sqlite"));
      try {
        const session = db.require("research", id);
        const proposal = {
          ...agent,
          systemPrompt: "Example: Synthetic Lilac 324",
        };
        session.turns[0]!.output.proposal = proposal;
        db.update("research", { ...session, pendingProposal: proposal });
      } finally {
        db.close();
      }
    }
    await f.restart();
    const turn = () =>
      f.app.execute("research.turn", { sessionId: id, index: 0 });
    const saved = await turn();
    resolveTarget.mockClear();
    await f.control(id, "resume");
    const resumed = await f.settled(id);
    expect(resumed.status).toBe(copied ? "failed" : "completed");
    expect(await turn()).toEqual(saved);
    expect(resumed.conversationId).toBe("fixture");
    if (copied) {
      expect(resumed.error).toMatch(/private reference answer/);
      expect(resumed.runIds).toEqual([baselineRunId]);
      expect(resolveTarget).not.toHaveBeenCalled();
    } else expect(resumed.runIds).toHaveLength(2);
  },
);

it("settles interruptions once and keeps usage with the original run across restart and resume", async () => {
  const ready = signal();
  let calls = 0;
  const f = await fixture({
    async researcher(input) {
      if (++calls === 1) {
        input.onEvent({
          type: "conversation.created",
          message: "ready",
          data: { conversationId: "fixture" },
        });
        ready.resolve();
        await new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        throw Object.assign(new Error("interrupted"), {
          code: "interrupted",
          executionFailure: {
            category: "unknown",
            transient: false,
            retrySafety: "unknown",
            usage: { inputTokens: 4 },
          },
        });
      }
      if (calls === 2) {
        await input.readEvidence({
          runId: JSON.parse(input.message).completedRun.runId,
          includeGold: true,
        });
        return next;
      }
      return stop;
    },
  });
  const { id, baselineRunId } = await f.launch();
  await ready.promise;
  await f.control(id, "halt");
  await f.settled(id);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    expect((await f.run(baselineRunId)).performance?.researcher).toMatchObject({
      inputTokens: 4,
      reporting: { outputTokens: { missing: 1, pending: 0 } },
    });
  }
  await f.control(id, "resume");
  const final = await f.settled(id);
  expect(final.status).toBe("completed");
  const { events } = await f.app.execute("research.get", { sessionId: id });
  const audit = events.find(
    (event) => event.type === "research.gold.retrieved",
  );
  expect(audit?.data).toMatchObject({ turn: 2 });
  expect(final.turns.map((turn) => turn.invocation)).toEqual([2, 3]);
  expect(
    await f.app.execute("research.turn", { sessionId: id, index: 0 }),
  ).toMatchObject({
    invocation: 2,
    outcome: { runId: baselineRunId },
  });
  expect(
    (await f.run(baselineRunId)).performance?.researcher.reporting?.outputTokens
      .missing,
  ).toBe(2);
  expect(
    (await f.run(final.currentRunId)).performance?.researcher.reporting
      ?.outputTokens.missing,
  ).toBe(1);
});

it("finishes a persisted session Cancel that did not reach its child before restart", async () => {
  const ready = signal();
  const f = await fixture({
    async execute({ signal }) {
      ready.resolve();
      await new Promise<void>((done) =>
        signal.addEventListener("abort", () => done()),
      );
      throw new Error("Interrupted");
    },
  });
  const { id, baselineRunId } = await f.launch();
  await ready.promise;
  await f.app.close();
  const db = new Database(join(f.directory, "workspace.sqlite"));
  try {
    db.update("research", {
      ...db.require("research", id),
      status: "cancelling",
      intent: "cancel",
    });
  } finally {
    db.close();
  }
  await f.restart();
  expect((await f.settled(id)).status).toBe("cancelled");
  expect((await f.run(baselineRunId)).run).toMatchObject({
    status: "cancelled",
    intent: "cancel",
  });
});

it.each([next, stop])(
  "keeps a decision through unresolved researcher cleanup and recovery",
  async (decision) => {
    let calls = 0;
    let blocked = false;
    const f = await fixture({
      async researcher() {
        blocked = calls === 0;
        return ++calls === 1
          ? {
              ...decision,
              cleanup: "unavailable" as const,
              usage: { inputTokens: 12 },
            }
          : stop;
      },
      async recover() {
        blocked = false;
        return { recovered: [], errors: [] };
      },
    });
    Object.defineProperty(f.runtime, "localCleanupBlocked", {
      get: () => blocked,
    });
    const { id } = await f.launch();
    const halted = await f.settled(id);
    expect(halted).toMatchObject({
      status: "halted",
      error: expect.stringMatching(/cleanup.*restart/i),
      turns: [
        {
          output: { usage: { inputTokens: 12 } },
          outcome: { control: decision.control },
        },
      ],
    });
    expect(halted.runIds).toHaveLength(1);
    expect(
      (await f.app.execute("research.get", { sessionId: id })).allowedActions,
    ).not.toContain("resume");
    await expect(f.control(id, "resume")).rejects.toThrow(/cleanup/i);
    await f.restart();
    await f.control(id, "resume");
    const final = await f.settled(id);
    expect(final.status).toBe("completed");
    expect(final.error).toBeUndefined();
    expect(final.runIds).toHaveLength(decision === next ? 2 : 1);
    expect(calls).toBe(final.runIds.length);
  },
);
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
it("preserves cancellation if candidate preparation also fails", async () => {
  const gate = signal(),
    ready = signal();
  const runtime = fixtureRuntime();
  const f = await fixture({
    async resolveTarget(target) {
      if (
        target.kind === "managed" &&
        target.agent.systemPrompt === "Candidate"
      ) {
        ready.resolve();
        await gate.promise;
        throw new Error("Configuration unavailable");
      }
      return runtime.resolveTarget(target);
    },
    async researcher() {
      return next;
    },
  });
  const { id } = await f.launch();
  await ready.promise;
  await f.control(id, "cancel");
  gate.resolve();
  expect((await f.settled(id)).status).toBe("cancelled");
});

it("records the retained run when a duplicate proposal causes another decision", async () => {
  let calls = 0;
  const f = await fixture({
    researcher: async () =>
      ++calls < 3 ? next : { ...stop, disposition: "discard" },
  });
  const s = await f.settled((await f.launch({ maxCandidates: 3 })).id);
  expect(s.runIds).toHaveLength(2);
  expect(s.bestRunId).toBe(s.runIds[1]);
  expect(s.turns[2]?.outcome).toMatchObject({
    acceptedKeep: false,
    retainedRunId: s.bestRunId,
    control: "stop",
  });
});

it.each([
  { limit: { maxTotalTokens: 6 }, reason: "Token budget reached." },
  { limit: { maxCostUsd: 6 }, reason: "Cost budget reached." },
  {
    limit: { maxTargetInvocations: 1 },
    reason:
      "The next candidate exceeds the remaining target invocation budget.",
  },
])(
  "records the effective stop when the next admission is blocked by $limit",
  async ({ limit, reason }) => {
    const f = await fixture({
      researcher: async () => ({
        ...next,
        usage: { inputTokens: 5, outputTokens: 0, costUsd: 5 },
      }),
      execute: async () => ({
        answer: 42,
        text: "42",
        usage: { inputTokens: 1, outputTokens: 0, costUsd: 1 },
      }),
    });
    const s = await f.settled((await f.launch(limit)).id);
    expect(s.runIds).toHaveLength(1);
    expect(s.stopReason).toBe(reason);
    expect(s.turns[0]?.outcome).toMatchObject({ control: "stop", reason });
  },
);

it("waits for the halted child's unresolved cleanup before settling cancellation", async () => {
  let recovered = 0;
  const f = await fixture({
    execute: async (input) => {
      await input.checkpoint({ id: "fixture" });
      return { answer: 42, text: "42", cleanup: "unavailable" };
    },
    recoverTarget: async () => {
      recovered++;
      return { cleanup: "complete", remoteCompletion: "unknown" };
    },
  });
  const { id, baselineRunId } = await f.launch();
  expect((await f.settled(id)).status).toBe("halted");
  const view = await f.app.execute("runs.control", {
    runId: baselineRunId,
    action: "cancel",
  });
  expect(view.run).toMatchObject({
    status: "cancelling",
    cleanupPending: true,
  });
  expect(view.controllingJob?.status).toBe("cancelling");
  expect((await f.settled(id)).status).toBe("cancelling");
  await f.restart();
  expect(recovered).toBe(1);
  expect((await f.run(baselineRunId)).run.status).toBe("cancelled");
  expect((await f.settled(id)).error).toBeUndefined();
  expect((await f.settled(id)).status).toBe("cancelled");
});

it("keeps the historical baseline judge when a paused proposal resumes after upgrade", async () => {
  const historical = agentSchema.shape.systemPrompt.parse(undefined);
  const gate = signal(),
    ready = signal();
  const runtime = fixtureRuntime();
  const prompts: string[] = [];
  let turns = 0;
  const f = await fixture({
    // Simulate the earlier resolver at publication, without editing any sealed data.
    resolveAgent: async (value) =>
      value.model === "judge" ? { ...value, systemPrompt: historical } : value,
    async resolveTarget(target) {
      if (
        target.kind === "managed" &&
        target.agent.systemPrompt === "Candidate"
      ) {
        ready.resolve();
        await gate.promise;
      }
      return runtime.resolveTarget(target);
    },
    async judge({ configuration }) {
      const prompt = configuration.agent!.systemPrompt;
      prompts.push(prompt);
      return { verdict: prompt === historical };
    },
    researcher: async () => (++turns === 1 ? next : stop),
  });
  const { id, baselineRunId } = await f.launch({
    selectionMetric: "llm",
    baseline: {
      ...f.baseline,
      judge: { enabled: true, agent: { ...agent, model: "judge" } },
    },
  });
  await ready.promise;
  await f.control(id, "pause");
  gate.resolve();
  const paused = await f.settled(id);
  expect(paused.status).toBe("paused");
  expect(paused.runIds).toEqual([baselineRunId]);
  const baseline = (await f.run(baselineRunId)).run.manifest;
  f.runtime.resolveAgent = runtime.resolveAgent;
  await f.restart();
  await f.control(id, "resume");
  const finished = await f.settled(id);
  expect(finished.status).toBe("completed");
  expect(prompts).toEqual([historical, historical]);
  expect(finished.bestRunId).toBe(finished.runIds[1]);
  expect((await f.run(finished.runIds[1]!)).run.manifest.judge).toEqual(
    baseline.judge,
  );
  expect((await f.run(baselineRunId)).run.manifest).toEqual(baseline);
});

it("recovers a received decision and its usage with an over-depth transcript", async () => {
  const nested = "[".repeat(997) + "42" + "]".repeat(997);
  const usage = { inputTokens: 321, outputTokens: 12 };
  const f = await fixture({
    researcher: async () => ({
      ...stop,
      usage,
      transcript: JSON.parse(nested),
    }),
  });
  const { id, baselineRunId } = await f.launch();
  expect((await f.settled(id)).status).toBe("completed");
  await f.restart();
  const summary = await f.settled(id);
  expect(summary.turns).toHaveLength(1);
  expect(summary.turns[0]?.outcome?.control).toBe("stop");
  expect(summary.turns[0]?.output).not.toHaveProperty("transcript");
  const turn = await f.app.execute("research.turn", {
    sessionId: id,
    index: 0,
  });
  expect(JSON.stringify(turn.output.transcript)).toBe(nested);
  expect((await f.run(baselineRunId)).performance?.researcher).toMatchObject({
    ...usage,
    turns: 1,
  });
});

it.each(["maxTotalTokens", "maxCostUsd"] as const)(
  "preserves a large %s across pause, restart and resume",
  async (field) => {
    const ceiling = 10_000_000_000_000_000;
    const answered: string[] = [];
    const f = await fixture({
      async execute({ question }) {
        answered.push(question.id);
        if (answered.length === 1) {
          const { researchSessions } = await f.app.execute("workspace.get", {});
          await f.control(researchSessions[0]!.id, "pause");
        }
        return {
          answer: 42,
          text: "42",
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.1 },
        };
      },
    });
    const bank = await f.app.execute<"banks.create">("banks.create", {
      name: "Two questions",
      questions: ["a", "b"].map((id) => ({ id, text: id, expected: 42 })),
    });
    const { id, baselineRunId } = await f.launch({
      baseline: {
        ...f.baseline,
        bankRevisionId: bank.id,
        limits: { concurrency: 1 },
      },
      [field]: ceiling,
    });
    expect((await f.settled(id)).status).toBe("paused");
    const first = (await f.run(baselineRunId)).attempts[0];
    await f.restart();
    await f.control(id, "resume");
    const completed = await f.settled(id);
    expect(completed.status).toBe("completed");
    expect(completed.configuration[field]).toBe(ceiling);
    expect(answered).toEqual(["a", "b"]);
    expect((await f.run(baselineRunId)).attempts[0]).toEqual(first);
  },
);

it("summarizes a completed baseline without scanning scores for every result", async () => {
  const repetitions = 40;
  let summary: unknown;
  const f = await fixture({
    async researcher({ message }) {
      summary = JSON.parse(message).baselineRun;
      return stop;
    },
  });
  const original = EvaluationService.prototype.original;
  let reads = 0;
  const spy = vi
    .spyOn(EvaluationService.prototype, "original")
    .mockImplementation(function (this: EvaluationService, run) {
      const score = original.call(this, run);
      if (score.published)
        for (const assessment of score.assessments) {
          const id = assessment.resultId;
          Object.defineProperty(assessment, "resultId", {
            get() {
              reads++;
              return id;
            },
          });
        }
      return score;
    });
  try {
    const session = await f.launch({
      baseline: { ...f.baseline, repetitions },
    });
    await f.settled(session.id);
    expect(summary).toMatchObject({
      correct: repetitions,
      judged: repetitions,
      coverage: 1,
    });
    expect(reads).toBeLessThanOrEqual(4 * repetitions);
  } finally {
    spy.mockRestore();
  }
});
