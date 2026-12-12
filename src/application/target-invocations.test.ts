import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import type { RuntimePort, TargetConfig } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";
import { TargetInvocations } from "./target-invocations.js";
import { externalCapabilities } from "../contracts/targets.js";
import type { TargetAdapter } from "../runtime/targets/contracts.js";
import { TargetRegistry } from "../runtime/targets/registry.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const target: TargetConfig = {
  kind: "external",
  adapterId: "session-fixture",
  adapterVersion: 1,
  name: "Fixture",
  configuration: { endpoint: "https://example.com" },
};
function snapshotDatabase(directory: string, snapshot: string) {
  const db = new DatabaseSync(join(directory, "workspace.sqlite"), {
    readOnly: true,
  });
  try {
    db.prepare("VACUUM INTO ?").run(join(snapshot, "workspace.sqlite"));
  } finally {
    db.close();
  }
}
async function recover(directory: string, invocations: TargetInvocations) {
  const db = new Database(join(directory, "workspace.sqlite"));
  try {
    await invocations.recover(db);
  } finally {
    db.close();
  }
}
async function fixture(cleanup: "complete" | "unavailable" = "complete") {
  const directory = await mkdtemp(join(tmpdir(), "aeh-invocations-"));
  directories.push(directory);
  const runtime = {
    execute: vi.fn(async (input: Parameters<RuntimePort["execute"]>[0]) => {
      await input.checkpoint({ session: "s" });
      return {
        answer: 42,
        text: "42",
        cleanup,
        evidenceScope: "answer-only" as const,
      };
    }),
    recoverTarget: vi.fn(async () => ({
      cleanup: "complete" as const,
      remoteCompletion: "unknown" as const,
    })),
  };
  const invocations = new TargetInvocations(directory, runtime);
  const input: Parameters<RuntimePort["execute"]>[0] = {
    target,
    attemptId: "sample_1",
    runId: "sample",
    repetition: 1,
    question: { id: "q", text: "Answer", tags: [] },
    artifactDirectory: directory,
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    signal: new AbortController().signal,
    onEvent() {},
    checkpoint: vi.fn(async () => {}),
  };
  return { directory, runtime, invocations, input };
}
it("clears the durable checkpoint only after confirmed cleanup", async () => {
  const f = await fixture();
  await f.invocations.execute(f.input);
  expect(f.input.checkpoint).toHaveBeenCalledWith({ session: "s" });
  expect(await readdir(join(f.directory, "target-invocations"))).toEqual([]);
});
it("recovers a sample or completed answer with unresolved resources without resending", async () => {
  const f = await fixture("unavailable");
  await f.invocations.execute(f.input);
  await recover(f.directory, new TargetInvocations(f.directory, f.runtime));
  expect(f.runtime.recoverTarget).toHaveBeenCalledTimes(1);
  expect(f.runtime.recoverTarget).toHaveBeenCalledWith(target, {
    session: "s",
  });
  expect(f.runtime.execute).toHaveBeenCalledTimes(1);
  expect(await readdir(join(f.directory, "target-invocations"))).toEqual([]);
});
it("retains recovery intent when cleanup cannot be confirmed", async () => {
  const f = await fixture("unavailable");
  await f.invocations.execute(f.input);
  f.runtime.recoverTarget.mockRejectedValueOnce(
    new Error("cleanup unavailable"),
  );
  await expect(recover(f.directory, f.invocations)).rejects.toThrow(
    "cleanup unavailable",
  );
  expect(await readdir(join(f.directory, "target-invocations"))).toEqual([
    "sample_1.json",
  ]);
});

it("reports multiple recovery failures after settling independent samples", async () => {
  const f = await fixture("unavailable");
  await Promise.all(
    ["a", "b", "c"].map((attemptId) =>
      f.invocations.execute({ ...f.input, attemptId }),
    ),
  );
  f.runtime.recoverTarget
    .mockRejectedValueOnce(new Error("First failed recovery"))
    .mockRejectedValueOnce(new Error("Second failed recovery"));
  await expect(recover(f.directory, f.invocations)).rejects.toMatchObject({
    code: "cleanup_failed",
    errors: [expect.any(Error), expect.any(Error)],
  });
  expect(f.runtime.recoverTarget).toHaveBeenCalledTimes(3);
  expect(await readdir(join(f.directory, "target-invocations"))).toHaveLength(
    2,
  );
});

it("requires acknowledgment when only the journal recorded an uncertain attempt", async () => {
  const { directory, runtime } = await fixture();
  const snapshot = await mkdtemp(join(directory, "snapshot-"));
  const journals = join(snapshot, "target-invocations");
  runtime.execute.mockImplementationOnce(async ({ checkpoint }) => {
    // Recreate the interval between journal rename and the first SQLite update.
    snapshotDatabase(directory, snapshot);
    await checkpoint({ session: "pending" });
    await cp(join(directory, "target-invocations"), journals, {
      recursive: true,
    });
    return answer;
  });
  const open = (dataDirectory: string) =>
    createApplication({ dataDirectory, runtime: fixtureRuntime(runtime) });
  const app = await open(directory);
  const bank = await app.execute("banks.create", {
    name: "Session",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target,
  });
  await app.waitForIdle();
  await app.close();

  const reopened = await open(snapshot);
  try {
    const runId = run.id;
    const view = await reopened.execute("runs.get", { runId });
    expect(runtime.recoverTarget).toHaveBeenCalledWith(target, {
      session: "pending",
    });
    expect(await readdir(journals)).toEqual([]);
    expect(view.attempts).toMatchObject([
      { status: "interrupted", remoteCompletion: "unknown" },
    ]);
    expect(view.resumeRequiresAcknowledgment).toBe(true);
    await expect(
      reopened.execute("runs.control", { runId, action: "resume" }),
    ).rejects.toMatchObject({
      code: "duplicate_work_acknowledgment_required",
    });
    expect(runtime.execute).toHaveBeenCalledTimes(1);
    await reopened.execute("runs.control", {
      runId,
      action: "resume",
      acknowledgeDuplicateWork: true,
    });
    await reopened.waitForIdle();
    expect(runtime.execute).toHaveBeenCalledTimes(2);
    expect((await reopened.execute("runs.get", { runId })).run.status).toBe(
      "completed",
    );
  } finally {
    await reopened.close();
  }
});

it("recovers independent journals and SQLite-only attempts while startup remains blocked", async () => {
  const { directory } = await fixture();
  const snapshot = join(directory, "snapshot");
  const journals = join(snapshot, "target-invocations");
  const pending: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const execute = vi.fn<RuntimePort["execute"]>(
    async ({ attemptId, checkpoint }) => {
      await checkpoint(attemptId);
      pending.push(attemptId);
      await hold;
      return answer;
    },
  );
  const recoverTarget = vi
    .fn<RuntimePort["recoverTarget"]>()
    .mockResolvedValueOnce({
      cleanup: "unavailable",
      remoteCompletion: "unknown",
    })
    .mockResolvedValue({
      cleanup: "complete",
      remoteCompletion: "not-dispatched",
    });
  const open = (dataDirectory: string) =>
    createApplication({
      dataDirectory,
      runtime: fixtureRuntime({ execute, recoverTarget }),
    });
  const app = await open(directory);
  const bank = await app.execute("banks.create", {
    name: "Session",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target,
    repetitions: 3,
    limits: { concurrency: 3 },
  });
  try {
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    await cp(join(directory, "target-invocations"), journals, {
      recursive: true,
    });
    // Simulate death after clearing one journal but before settling its attempt.
    await rm(join(journals, pending[2] + ".json"));
    snapshotDatabase(directory, snapshot);
  } finally {
    release();
    await app.close();
  }
  await expect(open(snapshot)).rejects.toMatchObject({
    code: "cleanup_failed",
  });
  const recovered = recoverTarget.mock.calls.map(
    ([, checkpoint]) => checkpoint,
  );
  expect(recovered.sort()).toEqual([...pending].sort());
  const failed = recoverTarget.mock.calls[0]![1];
  expect(await readdir(journals)).toEqual([`${failed}.json`]);
  const reopened = await open(snapshot);
  try {
    expect(recoverTarget).toHaveBeenCalledTimes(4);
    expect(recoverTarget).toHaveBeenLastCalledWith(target, failed);
    expect(await readdir(journals)).toEqual([]);
    const view = await reopened.execute("runs.get", { runId: run.id });
    expect(view.attempts.map((a) => a.remoteCompletion)).toEqual(
      Array(3).fill("not-dispatched"),
    );
    expect(view.resumeRequiresAcknowledgment).toBe(false);
    expect(execute).toHaveBeenCalledTimes(3);
  } finally {
    await reopened.close();
  }
});
it("retains checkpoints when cleanup fails", async () => {
  const f = await fixture();
  f.runtime.execute.mockImplementationOnce(async (input) => {
    await input.checkpoint({ session: "s" });
    throw Object.assign(new Error("interrupted"), { code: "cleanup_failed" });
  });
  await expect(f.invocations.execute(f.input)).rejects.toThrow("interrupted");
  await recover(f.directory, f.invocations);
  expect(f.runtime.recoverTarget).toHaveBeenCalledTimes(1);
});

it("settles resource intent after a rejection that guarantees cleanup", async () => {
  const f = await fixture();
  f.runtime.execute.mockImplementationOnce(async (input) => {
    await input.checkpoint({ session: "s" });
    throw new Error("transport failed after cleanup");
  });
  await expect(f.invocations.execute(f.input)).rejects.toThrow(
    "transport failed",
  );
  expect(await readdir(join(f.directory, "target-invocations"))).toEqual([]);
});

async function queuedFixture(invoke: TargetAdapter["invoke"], capacity = 1) {
  const { directory, input, runtime } = await fixture();
  const registry = new TargetRegistry(
    [
      {
        id: "session-fixture",
        version: 1,
        capabilities: externalCapabilities,
        validate: (value) => value,
        resolve: async (value) => value,
        invoke,
        recover: runtime.recoverTarget,
        close: async () => {},
      },
    ],
    capacity,
  );
  const invocations = new TargetInvocations(directory, {
    execute: (request) => registry.invoke(request),
    recoverTarget: registry.recover.bind(registry),
  });
  const events: string[] = [];
  const execute = (attemptId: string, signal = input.signal) =>
    invocations.execute({
      ...input,
      attemptId,
      signal,
      onEvent: (event) => events.push(`${attemptId} ${event.type}`),
    });
  return { directory, registry, events, execute };
}
const answer = {
  answer: 42,
  text: "42",
  cleanup: "complete",
  evidenceScope: "answer-only",
} as const;

it.each(["answer", "error"])(
  "holds the only slot through journal settlement and preserves the first %s",
  async (outcome) => {
    const failure = Object.assign(new Error("Endpoint failed"), {
      code: "http_error",
    });
    const invoke = vi.fn<TargetAdapter["invoke"]>(async (input) => {
      if (input.attemptId === "first") {
        await input.checkpoint({ session: "s" });
        vi.mocked(rm).mockRejectedValueOnce(new Error("Checkpoint busy"));
        if (outcome === "error") throw failure;
      }
      return answer;
    });
    const { execute, events, registry, directory } =
      await queuedFixture(invoke);
    const results = await Promise.allSettled([
      execute("first"),
      execute("queued"),
    ]);
    await registry.close();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "queued target.waiting",
      "first target.cleanup.unavailable",
    ]);
    expect(results[0]).toEqual(
      outcome === "answer"
        ? { status: "fulfilled", value: answer }
        : { status: "rejected", reason: failure },
    );
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { code: "cleanup_failed", beforeAdmission: true },
    });
    expect(registry.cleanupBlocked).toBe(true);
    expect(await readdir(join(directory, "target-invocations"))).toEqual([
      "first.json",
    ]);
  },
);

it("keeps queued calls cancellable while a checkpoint clears and releases the slot afterwards", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const clearing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const invoke = vi.fn<TargetAdapter["invoke"]>(async (input) => {
    if (input.attemptId === "first") {
      await input.checkpoint({ session: "s" });
      const fs =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      vi.mocked(rm).mockImplementationOnce(async (path, options) => {
        started();
        await held;
        await fs.rm(path, options);
      });
    }
    return answer;
  });
  const { execute, registry, directory } = await queuedFixture(invoke);
  const first = execute("first");
  await clearing;
  const controller = new AbortController();
  const cancelled = execute("cancelled", controller.signal);
  const next = execute("next");
  controller.abort(new Error("Stopped waiting"));
  try {
    await expect(cancelled).rejects.toThrow("Stopped waiting");
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
  await expect(Promise.all([first, next])).resolves.toEqual([answer, answer]);
  await registry.close();
  expect(registry.cleanupBlocked).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(await readdir(join(directory, "target-invocations"))).toEqual([]);
});

it("settles an independently active checkpoint even after another slot is blocked", async () => {
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { execute, registry, directory } = await queuedFixture(
    async (input) => {
      await input.checkpoint({ session: input.attemptId });
      if (input.attemptId === "failed")
        vi.mocked(rm).mockRejectedValueOnce(new Error("Checkpoint busy"));
      else await hold;
      return answer;
    },
    2,
  );
  const first = execute("failed");
  const independent = execute("independent");
  try {
    await expect(first).resolves.toEqual(answer);
    expect(registry.cleanupBlocked).toBe(true);
  } finally {
    finish();
  }
  await expect(independent).resolves.toEqual(answer);
  await registry.close();
  expect(await readdir(join(directory, "target-invocations"))).toEqual([
    "failed.json",
  ]);
});
