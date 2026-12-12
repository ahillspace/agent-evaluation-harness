import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { createApplication } from "../application/application.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import type { ProcessSpec } from "./process-supervisor.js";

const run = vi.hoisted(() => vi.fn<(spec: ProcessSpec) => Promise<unknown>>());
vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {},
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
      discover: runtime.discover.bind(runtime),
      close: runtime.close.bind(runtime),
    }),
  });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Fixture",
    questions: [{ id: "q", text: "Answer?", expected: 42 }],
  });
  const materialize = vi
    .spyOn(ConnectionService.prototype, "materialize")
    .mockResolvedValue({
      env: {},
      secrets: [],
      mcp: [
        {
          name: "tableau",
          command: "fixture",
          args: [],
          tools: ["sample"],
          env: {
            AUTH: "pat",
            SERVER: "https://example.invalid",
            PAT_VALUE: "fixture",
          },
        },
      ],
    });
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  cleanups.push(async () => finish());
  const start = vi.fn(async (spec: ProcessSpec) => {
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
        connections: [{ provider: "tableau", connectionId: "session" }],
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
  return { app, launch, materialize, start, finish, held };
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

it("halts on a lost managed binding and resumes the untouched slot after repair", async () => {
  const { launch, start, finish, materialize } = await fixture();
  const { control, idle } = await launch(1);
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  await control("pause");
  finish();
  const first = await idle();
  materialize.mockRejectedValueOnce(
    new Error("The connection settings changed."),
  );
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
  await control("resume");
  const repaired = await idle();
  expect(repaired.progress.completed).toBe(3);
  expect(repaired.results[0]).toEqual(first.results[0]);
  expect(start).toHaveBeenCalledTimes(3);
});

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
