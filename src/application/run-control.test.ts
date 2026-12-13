import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import type { AgentConfig, Control, RuntimePort } from "../contracts.js";
import { externalCapabilities } from "../contracts/targets.js";
import type { TargetAdapter } from "../runtime/targets/contracts.js";
import { TargetRegistry } from "../runtime/targets/registry.js";
import { createApplication } from "./application.js";

const agent: AgentConfig = {
  harness: "codex",
  model: "fixture",
  systemPrompt: "Answer.",
  settings: {},
  tools: [],
  connections: [],
};
const target = {
  kind: "external",
  adapterId: "session",
  adapterVersion: 1,
  name: "Session",
  configuration: {},
} as const;
const answer = {
  answer: 42,
  text: "42",
  cleanup: "complete",
  evidenceScope: "answer-only",
} as const;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function fixture(
  invoke: TargetAdapter["invoke"],
  capacity = 1,
  researcher?: RuntimePort["researcher"],
) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-control-"));
  cleanup.push(() => rm(dataDirectory, { recursive: true, force: true }));
  const recover = vi.fn(async () => ({
    cleanup: "complete" as const,
    remoteCompletion: "unknown" as const,
  }));
  let runtime: RuntimePort;
  async function open() {
    const registry = new TargetRegistry(
      [
        {
          id: target.adapterId,
          version: 1,
          capabilities: externalCapabilities,
          resolve: async (value) => value,
          validate: (value) => value,
          invoke,
          recover,
          close: async () => {},
        },
      ],
      capacity,
    );
    runtime = {
      ...fixtureRuntime(),
      get targetCleanupBlocked() {
        return registry.cleanupBlocked;
      },
      execute: (input) =>
        input.target.kind === "managed"
          ? Promise.resolve({ answer: 42, text: "42" })
          : registry.invoke(input),
      recoverTarget: registry.recover.bind(registry),
      researcher:
        researcher ??
        (async () => {
          throw new Error("Unused");
        }),
      discover: async () => ({
        harnesses: [],
        connectionProviders: [],
        maxConcurrency: capacity,
      }),
      close: () => registry.close(),
    };
    const application = await createApplication({ dataDirectory, runtime });
    cleanup.push(() => application.close());
    return application;
  }
  let app = await open();
  const bank = await app.execute("banks.create", {
    name: "Fixture",
    questions: [{ id: "q", text: "Answer?", expected: 42 }],
  });
  async function launch(repetitions = 3, concurrency = 1) {
    const {
      run: { id: runId },
    } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target,
      repetitions,
      limits: { concurrency },
    });
    const view = () => app.execute("runs.get", { runId });
    const control = (action: Control, acknowledgeDuplicateWork = false) =>
      app.execute("runs.control", { runId, action, acknowledgeDuplicateWork });
    return {
      view,
      control,
      idle: async () => {
        await app.waitForIdle();
        return view();
      },
    };
  }
  return {
    app,
    get runtime() {
      return runtime;
    },
    bank,
    launch,
    recover,
    restart: async () => {
      await app.close();
      app = await open();
    },
  };
}

it.each(["run", "research"])(
  "drains a cancelling %s before closing storage",
  async (owner) => {
    const entered = gate(),
      finish = gate();
    const hold = async ({
      signal,
    }: {
      signal: AbortSignal;
    }): Promise<never> => {
      entered.release();
      await finish.ready;
      if (signal.aborted)
        throw Object.assign(new Error("Stopped"), { code: "interrupted" });
      throw new Error("Expected cancellation");
    };
    const { app, bank, launch } = await fixture(hold, 1, hold);
    if (owner === "run") {
      const { control } = await launch();
      await entered.ready;
      await control("cancel");
    } else {
      const { session } = await app.execute("research.launch", {
        baseline: { bankRevisionId: bank.id, agent },
        researcher: agent,
        objective: "Accuracy",
        maxCandidates: 1,
      });
      await entered.ready;
      await app.execute("research.control", {
        sessionId: session.id,
        action: "cancel",
      });
    }
    const closing = Promise.allSettled([app.waitForIdle(), app.close()]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish.release();
    expect((await closing).map((outcome) => outcome.status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
  },
);

it.each([1, 4])(
  "pauses queued work at registry capacity %d without interrupting active requests",
  async (capacity) => {
    const finish = gate();
    const invoke = vi.fn<TargetAdapter["invoke"]>(async ({ signal }) => {
      await finish.ready;
      signal.throwIfAborted();
      return answer;
    });
    const f = await fixture(invoke, capacity);
    const { control, view, idle } = await f.launch(capacity + 1, capacity + 1);
    try {
      await vi.waitFor(async () =>
        expect(
          (await view()).events.some((e) => e.type === "target.waiting"),
        ).toBe(true),
      );
      await control("pause");
    } finally {
      finish.release();
    }
    const paused = await idle();
    expect(paused.run.status).toBe("paused");
    expect(paused.progress.completed).toBe(capacity);
    expect(invoke).toHaveBeenCalledTimes(capacity);
    expect(paused.attempts).toContainEqual(
      expect.objectContaining({
        status: "interrupted",
        remoteCompletion: "not-dispatched",
      }),
    );
    await control("resume");
    expect((await idle()).progress.completed).toBe(capacity + 1);
  },
);

it("requires confirmation only for resumable slots with an unresolved dispatch", async () => {
  const dispatched = gate(),
    beforeDispatch = gate(),
    replacing = gate(),
    finish = gate();
  let calls = 0;
  const f = await fixture(async ({ checkpoint, signal }) => {
    if (++calls <= 2) {
      if (calls === 1) {
        await checkpoint({ dispatched: true });
        dispatched.release();
      } else beforeDispatch.release();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
    } else if (calls === 3) {
      replacing.release();
      await finish.ready;
    }
    return answer;
  });
  const { control, idle } = await f.launch(2);
  await dispatched.ready;
  await control("halt");
  const stopped = await idle();
  await expect(control("resume")).rejects.toMatchObject({
    code: "duplicate_work_acknowledgment_required",
  });
  await control("resume", true);
  await beforeDispatch.ready;
  await control("halt");
  expect((await idle()).resumeRequiresAcknowledgment).toBe(true);
  await control("resume", true);
  await replacing.ready;
  try {
    await control("pause");
  } finally {
    finish.release();
  }
  const paused = await idle();
  await control("resume");
  expect((await idle()).progress.completed).toBe(2);
  expect(stopped.resumeRequiresAcknowledgment).toBe(true);
  expect(paused.resumeRequiresAcknowledgment).toBe(false);
});

it("preserves Cancel and a received answer until cleanup recovers", async () => {
  const dispatched = gate(),
    finish = gate();
  const f = await fixture(async ({ checkpoint }) => {
    await checkpoint({ dispatched: true });
    dispatched.release();
    await finish.ready;
    return { ...answer, cleanup: "unavailable" };
  });
  const { control, idle, view } = await f.launch();
  await dispatched.ready;
  try {
    await control("cancel");
  } finally {
    finish.release();
  }
  const blocked = await idle();
  expect(blocked.run).toMatchObject({ status: "cancelling", intent: "cancel" });
  expect(blocked.allowedActions).toEqual([]);
  expect(blocked.progress.completed).toBe(1);
  await f.restart();
  expect(f.recover).toHaveBeenCalledTimes(1);
  const recovered = await view();
  expect(recovered.run.status).toBe("cancelled");
  expect(recovered.run.error).toBeUndefined();
  expect(recovered.attempts).toHaveLength(1);
});

it.each([1, 2])(
  "preserves unfinished slots when cleanup needs recovery with %d workers",
  async (concurrency) => {
    let calls = 0;
    const finish = gate();
    const f = await fixture(async ({ checkpoint }) => {
      if (++calls === 1) {
        await checkpoint({ dispatched: true });
        await finish.ready;
        return { ...answer, cleanup: "unavailable" };
      }
      return answer;
    });
    const { control, idle, view } = await f.launch(3, concurrency);
    try {
      if (concurrency > 1)
        await vi.waitFor(async () =>
          expect(
            (await view()).events.some((e) => e.type === "target.waiting"),
          ).toBe(true),
        );
    } finally {
      finish.release();
    }
    const blocked = await idle();
    expect(blocked.run.status).toBe("halted");
    expect(blocked.run.error).toMatch(/recover/i);
    expect(blocked.allowedActions).toEqual(["cancel"]);
    await expect(control("resume")).rejects.toMatchObject({
      code: "cleanup_failed",
    });
    await expect(f.launch()).rejects.toMatchObject({ code: "cleanup_failed" });
    expect((await view()).attempts).toEqual(blocked.attempts);
    expect(blocked.progress).toMatchObject({ completed: 1, failed: 0 });
    await f.restart();
    await control("resume");
    const recovered = await idle();
    expect(recovered.run.error).toBeUndefined();
    expect(recovered.progress.completed).toBe(3);
    expect(
      recovered.events.some((e) => e.type === "target.cleanup.unavailable"),
    ).toBe(true);
    expect(calls).toBe(3);
  },
);

it.each(["pause", "halt", "cancel"] as const)(
  "repeated settled %s preserves the original duration and events",
  async (action) => {
    const started = gate(),
      finish = gate();
    const f = await fixture(async ({ signal }) => {
      started.release();
      await finish.ready;
      signal.throwIfAborted();
      return answer;
    });
    const { control, idle, view } = await f.launch();
    await started.ready;
    try {
      await control(action);
    } finally {
      finish.release();
    }
    const first = await idle();
    await control(action);
    const repeated = await view();
    expect(repeated.events).toEqual(first.events);
    expect(repeated.run.updatedAt).toEqual(first.run.updatedAt);
    expect(repeated.performance?.durationMs).toEqual(
      first.performance?.durationMs,
    );
  },
);

it("rejects new retries during cleanup while retaining idempotent replay", async () => {
  let calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1)
      throw Object.assign(new Error("No response"), { code: "target_failure" });
    return calls === 2 ? answer : { ...answer, cleanup: "unavailable" };
  });
  const source = await f.launch(1);
  const { run } = await source.idle();
  const retry = (idempotencyKey: string) =>
    f.app.execute("runs.retry-failed", {
      runId: run.id,
      acknowledgeDuplicateWork: true,
      idempotencyKey,
    });
  const original = await retry("original");
  await f.app.waitForIdle();
  await (await f.launch(1)).idle();
  expect((await retry("original")).run.id).toBe(original.run.id);
  await expect(retry("new")).rejects.toMatchObject({ code: "cleanup_failed" });
  expect((await source.view()).retryEligibility).toMatchObject({
    available: false,
    reason: expect.stringMatching(/recover/i),
  });
  expect(calls).toBe(3);
});

it("preserves Cancel during a fatal sibling failure even after the other workers settle", async () => {
  const both = gate(),
    finish = gate();
  let calls = 0;
  const f = await fixture(async ({ signal }) => {
    if (++calls === 1) {
      await both.ready;
      throw Object.assign(new Error("Connection refused"), {
        code: "infrastructure_failure",
      });
    }
    both.release();
    await finish.ready;
    signal.throwIfAborted();
    return answer;
  }, 2);
  const { view, control, idle } = await f.launch(3, 2);
  try {
    await vi.waitFor(async () =>
      expect((await view()).run.status).toBe("halting"),
    );
    expect((await control("cancel")).run.status).toBe("cancelling");
  } finally {
    finish.release();
  }
  const settled = await idle();
  expect(settled.run).toMatchObject({
    status: "cancelled",
    intent: "cancel",
    error: "Connection refused",
  });
  expect(settled.progress.failed).toBe(1);
  expect(settled.events.at(-1)?.type).toBe("run.cancelled");
  await f.restart();
  expect((await view()).run.status).toBe("cancelled");
});

it.each([
  undefined,
  {
    category: "provider-capacity",
    transient: true,
    retrySafety: "no-side-effects",
    usage: { inputTokens: 23, outputTokens: 1 },
  },
])(
  "preserves Cancel until the rejected session checkpoint recovers with classification %j",
  async (executionFailure) => {
    const started = gate(),
      finish = gate();
    const f = await fixture(async ({ checkpoint }) => {
      await checkpoint({ session: "s" });
      started.release();
      await finish.ready;
      throw Object.assign(new Error("Cleanup unavailable"), {
        code: "cleanup_failed",
        executionFailure,
      });
    });
    const { view, control, idle } = await f.launch();
    await started.ready;
    try {
      await control("cancel");
    } finally {
      finish.release();
    }
    const waiting = await idle();
    expect(waiting.run).toMatchObject({
      status: "cancelling",
      intent: "cancel",
      cleanupPending: true,
    });
    expect(waiting.attempts[0]).toMatchObject({
      status: "failed",
      error: "Cleanup unavailable",
    });
    if (executionFailure)
      expect(waiting.attempts[0]?.failure?.classification).toEqual(
        executionFailure,
      );
    expect(
      waiting.events.filter(
        (event) => event.type === "target.cleanup.unavailable",
      ),
    ).toMatchObject([{ attemptId: waiting.attempts[0]?.id }]);
    await f.restart();
    expect(f.recover).toHaveBeenCalledTimes(1);
    const reopened = await view();
    expect(reopened.run.status).toBe("cancelled");
    expect(reopened.attempts).toEqual(waiting.attempts);
  },
);

it("stops workers before draining pending commands and refuses late Run publication", async () => {
  const entered = gate(),
    finish = gate(),
    drain = gate(),
    preparing = gate();
  const invoke = vi.fn<TargetAdapter["invoke"]>(async ({ signal }) => {
    entered.release();
    await finish.ready;
    signal.throwIfAborted();
    return answer;
  });
  const f = await fixture(invoke);
  const { view } = await f.launch();
  await entered.ready;
  const { discover, resolveTarget } = f.runtime;
  f.runtime.discover = async () => {
    await drain.ready;
    return discover();
  };
  f.runtime.resolveTarget = async (target) => {
    preparing.release();
    await drain.ready;
    return resolveTarget.call(f.runtime, target);
  };
  const pending = Promise.allSettled([
    f.app.execute("runtime.discover", {}),
    f.launch(),
  ]);
  await preparing.ready;
  const closing = f.app.close();
  finish.release();
  try {
    await f.app.waitForIdle();
  } finally {
    drain.release();
  }
  const [, late] = await pending;
  await closing;
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(late).toMatchObject({
    status: "rejected",
    reason: { code: "unavailable" },
  });
  await f.restart();
  expect((await view()).run.status).toBe("halted");
});

it("halts a committed launch whose registration finishes after shutdown starts", async () => {
  const published = gate(),
    finish = gate();
  const invoke = vi.fn(async () => answer);
  const f = await fixture(invoke);
  f.runtime.externalTargets = {
    ...f.runtime.externalTargets,
    async withCredential(_target, publish) {
      const record = publish();
      published.release();
      await finish.ready;
      return record;
    },
  };
  const launching = f.launch(1);
  await published.ready;
  const closing = f.app.close();
  finish.release();
  const { view, control, idle } = await launching;
  await closing;
  await f.restart();
  const saved = await view();
  expect(saved.run.status).toBe("halted");
  expect(saved.events.some((event) => event.type === "run.recovered")).toBe(
    false,
  );
  expect(invoke).not.toHaveBeenCalled();
  await control("resume");
  expect((await idle()).progress.completed).toBe(1);
});
