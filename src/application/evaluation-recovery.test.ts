import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), "aeh-evaluation-recovery-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const marker = "saved-judge-response-" + "j".repeat(150_000);
async function fixture(onJudge?: (path: string) => void) {
  const path = await workspace();
  const execute = vi.fn(async () => ({ answer: 42, text: "42" }));
  const judge = vi.fn(async () => {
    onJudge?.(path);
    return { verdict: true, custom: marker };
  });
  const open = async (dataDirectory = path) => {
    const app = await createApplication({
      dataDirectory,
      runtime: fixtureRuntime({ execute, judge }),
    });
    cleanups.push(() => app.close());
    return app;
  };
  const app = await open();
  const bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q", text: "Count?", expected: 42 }],
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent },
  });
  await app.waitForIdle();
  await app.close();
  return { open, path, runId: run.id, execute, judge };
}

it("reopens settled scores without decoding judge payloads or replaying providers", async () => {
  const { open, runId, execute, judge } = await fixture();
  const parse = vi.spyOn(JSON, "parse");
  const app = await open();
  const decoded = parse.mock.calls.filter(([value]) =>
    value.includes(marker),
  ).length;
  parse.mockRestore();
  expect(decoded).toBe(0);
  const view = await app.execute("runs.get", { runId });
  const { assessments } = await app.execute("runs.attempt", {
    runId,
    attemptId: view.attempts[0]!.id,
  });
  expect(assessments[0]?.assessment.judge?.custom).toBe(marker);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledTimes(1);
});

it.each(["completed", "cancelled"] as const)(
  "recovers a sealed answer and missing original score exactly once on a %s run",
  async (status) => {
    const restored = await workspace();
    const filename = join(restored, "workspace.sqlite");
    // Capture the gap after sealing the answer but before recording the judgment.
    const { open, runId, execute, judge } = await fixture((path) => {
      const db = new DatabaseSync(join(path, "workspace.sqlite"));
      try {
        db.prepare("VACUUM INTO ?").run(filename);
      } finally {
        db.close();
      }
    });
    const db = new Database(filename);
    try {
      const run = db.require("run", runId);
      db.update("run", { ...run, status });
    } finally {
      db.close();
    }
    const first = await open(restored);
    await first.close();
    const second = await open(restored);
    const view = await second.execute("runs.get", { runId });
    expect(view.scoreSets).toMatchObject([
      {
        kind: "original",
        published: true,
        assessments: [
          {
            deterministic: { status: "correct" },
            judgeError: expect.stringContaining("without another model call"),
          },
        ],
      },
    ]);
    expect(
      view.events.filter((event) => event.type === "evaluation.recovered"),
    ).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledTimes(1);
  },
);

it("checks the seal on a different completed attempt even when the result was already graded", async () => {
  const { path, open, runId, execute, judge } = await fixture();
  const db = new Database(join(path, "workspace.sqlite"));
  try {
    const [result] = db.list("result", { runId });
    const previous = db.require("attempt", result!.completedAttemptId!);
    const changed = db.insert("attempt", {
      ...previous,
      id: "different",
      number: 2,
      output: { answer: 0, text: "0" },
    });
    db.update("result", {
      ...result!,
      attemptIds: [previous.id, changed.id],
      completedAttemptId: changed.id,
    });
  } finally {
    db.close();
  }
  await expect(open()).rejects.toMatchObject({ code: "evidence_integrity" });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledTimes(1);
});
