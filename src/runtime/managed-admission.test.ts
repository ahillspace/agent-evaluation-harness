import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "../application/application.js";
import { createRuntime } from "./index.js";
import { ProcessSupervisor, type ProcessSpec } from "./process-supervisor.js";

const run = vi.hoisted(() => vi.fn<(spec: ProcessSpec) => Promise<unknown>>());
vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {
      allocate: async () => randomUUID(),
      owns: async () => true,
      write: async () => {},
      read: async () => JSON.stringify({ patValue: "fixture-pat" }),
      delete: async () => {},
    },
    supervisor: {
      recover: async () => ({ recovered: 0 }),
      run,
      close: async () => {},
    },
  }),
}));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  run.mockReset();
});

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-managed-admission-"));
  cleanups.push(() => rm(dataDirectory, { recursive: true, force: true }));
  const runtime = createRuntime({ stateDirectory: dataDirectory });
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime({
      execute: runtime.execute.bind(runtime),
      resolveAgent: runtime.resolveAgent.bind(runtime),
      saveConnection: runtime.saveConnection.bind(runtime),
      deleteConnection: runtime.deleteConnection.bind(runtime),
      discover: runtime.discover.bind(runtime),
      close: runtime.close.bind(runtime),
    }),
  });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Fixture",
    questions: [{ id: "q", text: "Answer?", expected: 42 }],
  });
  const connection = {
    provider: "tableau",
    name: "Fixture",
    settings: {
      server: "https://example.invalid",
      patName: "team",
      mcpCommand: process.execPath,
    },
    credentials: { patValue: "fixture-pat" },
  };
  const { id } = await app.execute<"connections.save">(
    "connections.save",
    connection,
  );
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  cleanups.push(async () => finish());
  const start = vi.fn<(spec: ProcessSpec) => Promise<unknown>>(async (spec) => {
    await held;
    spec.signal?.throwIfAborted();
    await writeFile(
      join(spec.cwd, "answer.json"),
      JSON.stringify({ answer: 42 }),
    );
    return { exitCode: 0, stderr: "" };
  });
  run.mockImplementation(async (spec) =>
    spec.args.includes("--version")
      ? { exitCode: 0, stdout: "2.1.248" }
      : start(spec),
  );
  async function launch(concurrency: number) {
    const {
      run: { id: runId },
    } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      repetitions: 3,
      limits: { concurrency },
      agent: {
        ...fixtureAgent,
        harness: "claude",
        tools: ["sample"],
        connections: [{ provider: "tableau", connectionId: id }],
      },
    });
    const view = () => app.execute("runs.get", { runId });
    const control = (action: "pause" | "resume" | "halt" | "cancel") =>
      app.execute("runs.control", { runId, action });
    return {
      view,
      control,
      idle: async () => {
        await app.waitForIdle();
        return view();
      },
    };
  }
  return { app, launch, connection, id, start, finish, held };
}

it.each(["pause", "halt", "cancel"] as const)(
  "keeps a Tableau waiter undispatched on %s",
  async (action) => {
    const { launch, start, finish } = await fixture();
    const { view, control, idle } = await launch(2);
    await vi.waitFor(async () => {
      expect(start).toHaveBeenCalledTimes(1);
      expect(
        (await view()).events.some((e) => e.type === "runtime.waiting"),
      ).toBe(true);
    });
    await control(action);
    finish();
    const stopped = await idle();
    expect(start).toHaveBeenCalledTimes(1);
    expect(stopped.progress).toMatchObject({
      completed: action === "pause" ? 1 : 0,
      failed: 0,
    });
    expect(stopped.performance?.attempts).toBe(1);
    const waiting = stopped.events.find((e) => e.type === "runtime.waiting")!;
    expect(
      stopped.attempts.filter((a) => a.notDispatched).map((a) => a.id),
    ).toEqual([waiting.attemptId]);
    if (action === "pause") {
      await control("resume");
      expect((await idle()).progress.completed).toBe(3);
      expect(start).toHaveBeenCalledTimes(3);
    }
  },
);

it.each(["pause", "halt", "cancel"] as const)(
  "excludes an unlaunched process from invocation counts on %s during preparation",
  async (action) => {
    const { launch, held, finish, start } = await fixture();
    const prepare = vi.fn(() => held);
    const cleanup = vi.fn(async () => {});
    const spawn = vi.fn(async () => {
      throw new Error("Unexpected launch");
    });
    const supervisor = new ProcessSupervisor({
      driver: {
        capabilities: { hardDescendantLimit: false },
        recover: async () => ({ recovered: 0 }),
        prepare,
        launch: spawn,
        cleanup,
      },
    });
    await supervisor.recover();
    start.mockImplementation((spec) => supervisor.run(spec));
    const { control, idle } = await launch(1);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    await control(action);
    finish();
    const stopped = await idle();
    expect(spawn).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(supervisor.activeReservations).toBe(0);
    await supervisor.close();
    expect(stopped.performance?.attempts).toBe(0);
    expect(stopped.attempts).toMatchObject([
      { status: "interrupted", notDispatched: true },
    ]);
  },
);

it.each(["changed", "deleted"])(
  "halts on a %s managed binding and explains recovery",
  async (reason) => {
    const { app, launch, start, finish, connection, id } = await fixture();
    const { control, idle } = await launch(1);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await control("pause");
    finish();
    const first = await idle();
    if (reason === "deleted") {
      await app.execute("connections.delete", { connectionId: id });
      const replacement = await app.execute<"connections.save">(
        "connections.save",
        connection,
      );
      expect(replacement.id).not.toBe(id);
    } else {
      await app.execute("connections.save", {
        ...connection,
        id,
        settings: { ...connection.settings, site: "changed" },
      });
    }
    await control("resume");
    const blocked = await idle();
    expect(blocked.run.status).toBe("halted");
    expect(blocked.attempts[1]?.notDispatched).toBe(true);
    expect(blocked.run.error).toMatch(/connection/i);
    expect(blocked.results.map((r) => r.status)).toEqual([
      "completed",
      "interrupted",
      "pending",
    ]);
    expect(start).toHaveBeenCalledTimes(1);
    if (reason === "deleted") {
      expect(blocked.run.error).toMatch(/new run.*replacement connection/i);
      expect(blocked.run.error).not.toContain(id);
      return;
    }
    expect(blocked.run.error).toMatch(/restore.*resum/i);
    await app.execute("connections.save", { ...connection, id });
    await control("resume");
    const repaired = await idle();
    expect(repaired.progress.completed).toBe(3);
    expect(repaired.results[0]).toEqual(first.results[0]);
    expect(start).toHaveBeenCalledTimes(3);
  },
);

it("interrupts discovery without running follow-up probes when closing", async () => {
  const { app, held, finish } = await fixture();
  run.mockImplementation(async () => {
    await held;
    return { exitCode: 0, stdout: "2.3.2" };
  });
  const discovery = Promise.allSettled([app.execute("runtime.discover", {})]);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  const closing = app.close();
  finish();
  await Promise.all([closing, discovery]);
  expect(run.mock.calls.map(([spec]) => spec.args)).toEqual([
    ["--version"],
    ["--version"],
    ["--version"],
  ]);
  expect(run.mock.calls.every(([spec]) => spec.signal?.aborted)).toBe(true);
});
