import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("checks safe retries without loading failed transcripts on each observation", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  const marker = "failure-transcript-" + "x".repeat(100_000);
  const runtime = fixtureRuntime({
    async execute() {
      throw Object.assign(new Error("Busy"), {
        code: "target_failure",
        evidence: { transcript: [marker] },
        executionFailure: {
          category: "provider-capacity",
          transient: true,
          retrySafety: "no-side-effects",
          retryAfterMs: 120_000,
        },
      });
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Question", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      agent: fixtureAgent,
      bankRevisionId: bank.id,
      repetitions: 3,
    });
    await app.waitForIdle();
    const runId = run.id;
    const full = await app.execute("runs.get", { runId });
    const detail = await app.execute("runs.attempt", {
      runId,
      attemptId: full.attempts[0]!.id,
    });
    expect(detail.attempt.failure?.transport).toEqual({ transcript: [marker] });
    const parse = vi.spyOn(JSON, "parse");
    try {
      const view = await app.execute("runs.observe", { runId });
      expect(view.retryEligibility).toMatchObject({
        available: true,
        requiresAcknowledgment: false,
        resultIds: full.results.map((result) => result.id),
      });
      expect(parse.mock.calls.some(([input]) => input.includes(marker))).toBe(
        false,
      );
    } finally {
      parse.mockRestore();
    }
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it("checks every attempt in the selected retry slots after a halt and restart", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  let started!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  const runtime = fixtureRuntime({
    async execute({ onEvent, signal }) {
      if (++calls === 1) {
        onEvent({ type: "tool.started", message: "Tool started" });
        started();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        signal.throwIfAborted();
      }
      throw Object.assign(new Error("Busy"), {
        code: "target_failure",
        executionFailure: {
          category: "provider-capacity",
          transient: true,
          retrySafety: "not-started",
          retryAfterMs: 120_000,
        },
      });
    },
  });
  let app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Question", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      agent: fixtureAgent,
      bankRevisionId: bank.id,
      repetitions: 2,
      limits: { concurrency: 1 },
    });
    const runId = run.id;
    await toolStarted;
    await app.execute("runs.control", { runId, action: "halt" });
    await app.waitForIdle();
    await app.execute("runs.control", { runId, action: "resume" });
    await app.waitForIdle();
    await app.close();
    app = await createApplication({ dataDirectory, runtime });
    const view = await app.execute("runs.get", { runId });
    expect(
      view.attempts.map((a) => a.failure?.classification?.retrySafety),
    ).toEqual(["unsafe", "not-started", "not-started"]);
    expect(view.retryEligibility).toMatchObject({
      available: true,
      requiresAcknowledgment: true,
    });
    const input = { runId, idempotencyKey: "retry" };
    await expect(app.execute("runs.retry-failed", input)).rejects.toMatchObject(
      { code: "duplicate_work_acknowledgment_required" },
    );
    const resultIds = [view.results[1]!.id];
    const retry = await app.execute("runs.retry-failed", {
      ...input,
      resultIds,
    });
    await app.waitForIdle();
    expect(retry.run.retryOf).toEqual({ runId, resultIds });
    expect(retry.results.map((r) => r.repetition)).toEqual([2]);
    const replay = await app.execute("runs.retry-failed", {
      ...input,
      resultIds,
    });
    expect(replay.run.id).toBe(retry.run.id);
    expect(calls).toBe(4);

    const linked = await app.execute("runs.retry-failed", {
      runId,
      resultIds: view.results.map((r) => r.id).reverse(),
      idempotencyKey: "linked",
      acknowledgeDuplicateWork: true,
    });
    await app.waitForIdle();
    await app.close();
    app = await createApplication({ dataDirectory, runtime });
    const observed = await app.execute("runs.observe", {
      runId: linked.run.id,
    });
    expect(observed.retryEligibility?.requiresAcknowledgment).toBe(true);
    const next = { runId: linked.run.id, idempotencyKey: "next" };
    await expect(
      app.execute("runs.retry-failed", {
        ...next,
        resultIds: [observed.results[1]!.id],
      }),
    ).rejects.toMatchObject({ code: "duplicate_work_acknowledgment_required" });
    const safe = await app.execute("runs.retry-failed", {
      ...next,
      resultIds: [observed.results[0]!.id],
    });
    expect(safe.results.map((r) => r.repetition)).toEqual([2]);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it("pins a compact retry to the confirmed failures and respects external dispatch history", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  let calls = 0;
  const runtime = fixtureRuntime({
    async execute({ checkpoint }) {
      if (++calls === 1) await checkpoint({ dispatched: true });
      throw Object.assign(new Error("Timeout"), { code: "timeout" });
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Test?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      target: {
        kind: "external",
        adapterId: "test",
        adapterVersion: 1,
        name: "Example",
        configuration: {},
      },
      bankRevisionId: bank.id,
      repetitions: 2,
    });
    await app.waitForIdle();
    const original = await app.execute("runs.get", { runId: run.id });
    expect(original.attempts.map((a) => a.remoteCompletion)).toEqual([
      "unknown",
      "not-dispatched",
    ]);
    const input = {
      runId: run.id,
      idempotencyKey: "all",
      acknowledgeDuplicateWork: true,
    };
    const selectionDigest = original.retryEligibility!.selectionDigest;
    expect(selectionDigest).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      app.execute("runs.retry-failed", {
        ...input,
        selectionDigest: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    const linked = await app.execute("runs.retry-failed", {
      ...input,
      selectionDigest,
    });
    const replay = await app.execute("runs.retry-failed", {
      ...input,
      selectionDigest,
      acknowledgeDuplicateWork: false,
    });
    expect(replay.run.id).toBe(linked.run.id);
    expect(linked.run.retryOf?.resultIds).toEqual(
      original.results.map((r) => r.id),
    );
    await app.waitForIdle();
    const observed = await app.execute("runs.observe", {
      runId: linked.run.id,
    });
    expect(observed.retryEligibility?.requiresAcknowledgment).toBe(true);
    const subset = { runId: linked.run.id, idempotencyKey: "subset" };
    await expect(
      app.execute("runs.retry-failed", subset),
    ).rejects.toMatchObject({ code: "duplicate_work_acknowledgment_required" });
    const safe = await app.execute("runs.retry-failed", {
      ...subset,
      resultIds: [observed.results[1]!.id],
    });
    await app.waitForIdle();
    expect(
      (await app.execute("runs.get", { runId: safe.run.id })).retryEligibility
        ?.requiresAcknowledgment,
    ).toBe(false);
    expect(calls).toBe(5);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it.each(["pause", "halt"] as const)(
  "interrupts backoff on %s and honors the remaining delay on restart",
  async (action) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
    let calls = 0;
    const runtime = fixtureRuntime({
      async execute() {
        if (++calls === 1)
          throw Object.assign(new Error("Busy"), {
            code: "target_failure",
            executionFailure: {
              category: "provider-capacity",
              transient: true,
              retrySafety: "not-started",
              retryAfterMs: 1500,
            },
          });
        return { answer: 42, text: "42" };
      },
    });
    let app = await createApplication({ dataDirectory, runtime });
    try {
      const bank = await app.execute("banks.create", {
        name: "Bank",
        questions: [{ id: "q", text: "Test?", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: fixtureAgent,
        bankRevisionId: bank.id,
      });
      const runId = run.id;
      const waiting = await vi.waitFor(async () => {
        const view = await app.execute("runs.get", { runId });
        const event = view.events.find(
          (e) => e.type === "question.retry.waiting",
        );
        if (!event) throw new Error("Waiting for capacity failure");
        return event;
      });
      const deadline = Date.parse(waiting.createdAt) + 1500;
      await app.execute("runs.control", { runId, action });
      await app.waitForIdle();
      expect(Date.now()).toBeLessThan(deadline);
      await app.close();
      app = await createApplication({ dataDirectory, runtime });
      await app.execute("runs.control", { runId, action: "resume" });
      await app.waitForIdle();
      const view = await app.execute("runs.get", { runId });
      expect(Date.parse(view.attempts[1]!.startedAt)).toBeGreaterThanOrEqual(
        deadline,
      );
      expect(view.progress.completed).toBe(1);
      expect(calls).toBe(2);
    } finally {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  },
);

it("checks later external dispatches before retrying the original slot again", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  let calls = 0;
  const runtime = fixtureRuntime({
    async execute({ checkpoint }) {
      if (++calls === 3) await checkpoint({ dispatched: true });
      throw Object.assign(new Error("Timeout"), { code: "timeout" });
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Test?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      target: {
        kind: "external",
        adapterId: "test",
        adapterVersion: 1,
        name: "Example",
        configuration: {},
      },
      bankRevisionId: bank.id,
      repetitions: 2,
    });
    await app.waitForIdle();
    const runId = run.id;
    const original = await app.execute("runs.get", { runId });
    expect(original.retryEligibility?.requiresAcknowledgment).toBe(false);
    const retrySecondSlot = (
      idempotencyKey: string,
      acknowledgeDuplicateWork = false,
    ) =>
      app.execute("runs.retry-failed", {
        runId,
        resultIds: [original.results[1]!.id],
        acknowledgeDuplicateWork,
        idempotencyKey,
      });
    const retry = await retrySecondSlot("first");
    await app.waitForIdle();
    const linked = await app.execute("runs.get", { runId: retry.run.id });
    expect(linked.attempts[0]?.remoteCompletion).toBe("unknown");
    expect(
      (await app.execute("runs.observe", { runId })).retryEligibility
        ?.requiresAcknowledgment,
    ).toBe(true);
    expect((await retrySecondSlot("first")).run.id).toBe(retry.run.id);
    expect((await retrySecondSlot("first", true)).run.id).toBe(retry.run.id);
    await expect(
      app.execute("runs.retry-failed", {
        runId,
        resultIds: [original.results[0]!.id],
        idempotencyKey: "first",
        acknowledgeDuplicateWork: true,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(retrySecondSlot("second")).rejects.toMatchObject({
      code: "duplicate_work_acknowledgment_required",
    });
    await app.execute("runs.retry-failed", {
      runId,
      resultIds: [original.results[0]!.id],
      idempotencyKey: "other",
    });
    await app.waitForIdle();
    expect(calls).toBe(4);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it("requires acknowledgment on Resume only for matching external retries across restart", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  let calls = 0;
  const runtime = fixtureRuntime({
    async execute({ checkpoint, signal }) {
      if (++calls <= 2)
        throw Object.assign(new Error("Timeout"), { code: "timeout" });
      if (calls === 3) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        signal.throwIfAborted();
      }
      await checkpoint({ dispatched: true });
      return { answer: 42, text: "42" };
    },
  });
  let app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Test?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      target: {
        kind: "external",
        adapterId: "test",
        adapterVersion: 1,
        name: "Example",
        configuration: {},
      },
      bankRevisionId: bank.id,
      repetitions: 2,
    });
    await app.waitForIdle();
    const original = await app.execute("runs.get", { runId: run.id });
    const retry = (index: number, idempotencyKey: string) =>
      app.execute("runs.retry-failed", {
        runId: run.id,
        resultIds: [original.results[index]!.id],
        idempotencyKey,
      });
    const halted = await retry(0, "unsent");
    const runId = halted.run.id;
    await vi.waitFor(() => expect(calls).toBe(3));
    await app.execute("runs.control", { runId, action: "halt" });
    await app.waitForIdle();
    await retry(1, "different");
    await app.waitForIdle();
    const before = await app.execute("runs.get", { runId });
    expect(before.attempts[0]?.remoteCompletion).toBe("not-dispatched");
    expect(before.resumeRequiresAcknowledgment).toBe(false);
    await retry(0, "same");
    await app.waitForIdle();
    await app.close();
    app = await createApplication({ dataDirectory, runtime });
    expect(
      (await app.execute("runs.observe", { runId }))
        .resumeRequiresAcknowledgment,
    ).toBe(true);
    await expect(
      app.execute("runs.control", { runId, action: "resume" }),
    ).rejects.toMatchObject({ code: "duplicate_work_acknowledgment_required" });
    expect(calls).toBe(5);
    await app.execute("runs.control", {
      runId,
      action: "resume",
      acknowledgeDuplicateWork: true,
    });
    await app.waitForIdle();
    expect(calls).toBe(6);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it("protects queued retry slots during concurrent requests while preserving replay and disjoint work", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retry-"));
  let calls = 0;
  const runtime = fixtureRuntime({
    async execute({ checkpoint }) {
      if (++calls <= 2)
        throw Object.assign(new Error("Timeout"), { code: "timeout" });
      await checkpoint({ dispatched: true });
      return { answer: 42, text: "42" };
    },
  });
  const app = await createApplication({ dataDirectory, runtime });
  try {
    const bank = await app.execute("banks.create", {
      name: "Bank",
      questions: [{ id: "q", text: "Test?", expected: 42 }],
    });
    const { run } = await app.execute("runs.launch", {
      target: {
        kind: "external",
        adapterId: "test",
        adapterVersion: 1,
        name: "Example",
        configuration: {},
      },
      bankRevisionId: bank.id,
      repetitions: 2,
    });
    await app.waitForIdle();
    const original = await app.execute("runs.get", { runId: run.id });
    const retry = (index: number, idempotencyKey: string) =>
      app.execute("runs.retry-failed", {
        runId: run.id,
        resultIds: [original.results[index]!.id],
        idempotencyKey,
      });
    const [first, duplicate, replay, other] = await Promise.allSettled([
      retry(0, "first"),
      retry(0, "duplicate"),
      retry(0, "first"),
      retry(1, "other"),
    ]);
    await app.waitForIdle();
    expect(duplicate).toMatchObject({
      status: "rejected",
      reason: { code: "duplicate_work_acknowledgment_required" },
    });
    if (first.status === "rejected") throw first.reason;
    expect(other.status).toBe("fulfilled");
    expect(replay).toMatchObject({
      status: "fulfilled",
      value: { run: { id: first.value.run.id } },
    });
    expect(calls).toBe(4);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
