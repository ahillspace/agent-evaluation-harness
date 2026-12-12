import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import {
  createApplication,
  type Application,
} from "../application/application.js";
import { Database } from "./database.js";

let app: Application, directory: string, bankRevisionId: string;
const runtime = fixtureRuntime();
const judge = { enabled: true, agent };
const open = () => createApplication({ dataDirectory: directory, runtime });
const raw = () => new DatabaseSync(join(directory, "workspace.sqlite"));
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "aeh-seals-"));
  app = await open();
  const bank = await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q", text: "Question", expected: 42 }],
  });
  bankRevisionId = bank.id;
  runtime.judge = vi.fn(async () => ({ verdict: true }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await rm(directory, { recursive: true, force: true });
});
async function launch(withJudge = false, repetitions = 1) {
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    agent,
    bankRevisionId,
    repetitions,
    ...(withJudge ? { judge } : {}),
  });
  await app.waitForIdle();
  return run.id;
}
const deep = "[".repeat(997) + "42" + "]".repeat(997);
it("seals deeply nested LLM evidence and keeps it available for review after restart", async () => {
  const runId = await launch(false, 2);
  runtime.judge = vi
    .fn()
    .mockResolvedValueOnce({ verdict: true, custom: JSON.parse(deep) })
    .mockRejectedValueOnce(new Error("temporary failure"))
    .mockResolvedValue({ verdict: true });
  const pass = await app.execute<"runs.assess">("runs.assess", {
    runId,
    name: "Judge",
    source: "llm",
    judge,
  });
  await app.close();
  app = await open();
  const detail = await app.execute("runs.export-assessment", {
    runId,
    passId: pass.id,
  });
  const review = await app.execute("runs.review-assessment", {
    runId,
    name: "Review",
    parentPassId: pass.id,
    overrides: [
      {
        resultId: pass.judgments[0]!.resultId,
        verdict: null,
        note: "Checked.",
      },
    ],
  });
  for (const saved of [detail, review]) {
    expect(saved.coverage.correct).toBe(1);
    expect(JSON.stringify(saved.judgments[0]!.response)).toContain(deep);
  }
  const retry = await app.execute("runs.retry-assessment", {
    runId,
    passId: pass.id,
  });
  expect(retry.coverage.correct).toBe(2);
  const retried = await app.execute("runs.export-assessment", {
    runId,
    passId: retry.id,
  });
  expect(JSON.stringify(retried.judgments[0]!.response)).toContain(deep);
  const view = await app.execute("runs.observe", { runId });
  expect(JSON.stringify(view.assessmentPasses)).not.toContain(deep);
  expect(runtime.judge).toHaveBeenCalledTimes(3);
});
it("recovers a deep v6 checkpoint without resending the request", async () => {
  const runId = await launch();
  vi.spyOn(Database.prototype, "sealAssessment").mockImplementationOnce(() => {
    throw new Error("interruption");
  });
  await expect(
    app.execute<"runs.assess">("runs.assess", {
      runId,
      name: "Judge",
      source: "llm",
      judge,
    }),
  ).rejects.toThrow("interruption");
  await app.close();
  const db = raw();
  let passId: string;
  try {
    const row = db
      .prepare("SELECT pass_id,value FROM assessment_checkpoints")
      .get()!;
    passId = String(row.pass_id);
    const judgment = JSON.parse(String(row.value));
    judgment.response.custom = JSON.parse(deep);
    db.prepare("UPDATE assessment_checkpoints SET value=?").run(
      JSON.stringify(judgment),
    );
    db.exec("PRAGMA user_version=6");
  } finally {
    db.close();
  }
  for (let i = 0; i < 2; i++) {
    app = await open();
    const pass = await app.execute("runs.export-assessment", { runId, passId });
    expect(pass.status).toBe("interrupted");
    expect(pass.coverage.correct).toBe(1);
    expect(JSON.stringify(pass.judgments[0]!.response)).toContain(deep);
    await app.close();
  }
  expect(runtime.judge).toHaveBeenCalledTimes(1);
});
it.each([false, true])(
  "shows recovered original grades after polling a failed write (legacy sealed projection %s)",
  async (legacy) => {
    const db = raw();
    try {
      db.exec(`CREATE TRIGGER fail_grade BEFORE INSERT ON records WHEN NEW.kind='assessment'
             BEGIN SELECT RAISE(ABORT,'Grade write failed'); END`);
      const runId = await launch(true);
      db.exec("DROP TRIGGER fail_grade");
      const before = await app.execute("workspace.get", {});
      expect(before.runs[0]?.graded).toBe(0);
      const passId = before.runs[0]!.selectedAssessmentPassId!;
      const bytes = () =>
        db
          .prepare(
            "SELECT value FROM records WHERE kind='assessmentPass' AND id=?",
          )
          .get(passId)?.value;
      if (legacy) {
        const pass = await app.execute("runs.assessment", { runId, passId });
        db.prepare(
          "INSERT OR IGNORE INTO records(kind,id,value) VALUES('assessmentPass',?,?)",
        ).run(passId, JSON.stringify({ ...pass, status: "completed" }));
        db.exec("PRAGMA user_version=6");
      } else expect.soft(bytes()).toBeUndefined();
      const original = bytes();
      await app.close();
      app = await open();
      const listed = await app.execute("runs.list", {});
      expect(listed.runs[0]).toMatchObject({
        graded: 1,
        accuracy: 1,
        selectedAssessmentPassId: passId,
      });
      const detail = await app.execute("runs.export-assessment", {
        runId,
        passId,
      });
      expect(detail.judgments[0]?.status).toBe("correct");
      const other = await launch();
      const comparison = await app.execute("runs.compare", {
        runIds: [runId, other],
      });
      expect(comparison.rows[0]).toMatchObject({ graded: 1, accuracy: 1 });
      if (legacy) expect(bytes()).toBe(original);
      const llmId = `original_llm_${runId}`;
      await app.execute("runs.select-assessment", { runId, passId: llmId });
      await app.close();
      app = await open();
      const persisted = await app.execute("runs.get", { runId });
      expect(persisted.selectedAssessmentPassId).toBe(llmId);
      expect(
        persisted.assessmentPasses?.find((p) => p.id === llmId)?.coverage
          .errors,
      ).toBe(1);
      expect(runtime.judge).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  },
);
it("seals launch-time judge evidence in the original score and recovers a pre-seal workspace", async () => {
  const snapshot = join(directory, "interrupted");
  await mkdir(snapshot);
  runtime.judge = vi.fn(async () => ({
    verdict: true,
    custom: JSON.parse(deep),
  }));
  const insert = Database.prototype.insert;
  vi.spyOn(Database.prototype, "insert").mockImplementation(function (
    this: Database,
    kind,
    record,
    immutable,
  ) {
    if (kind === "scoreSet") {
      const db = raw();
      try {
        db.prepare("VACUUM INTO ?").run(join(snapshot, "workspace.sqlite"));
      } finally {
        db.close();
      }
    }
    return insert.call(this, kind, record, immutable);
  });
  const runId = await launch(true);
  vi.restoreAllMocks();
  const check = async () => {
    const view = await app.execute("runs.get", { runId });
    expect(view.run.status).toBe("completed");
    expect(JSON.stringify(view.scoreSets)).not.toContain(deep);
    const attempt = await app.execute("runs.attempt", {
      runId,
      attemptId: view.attempts[0]!.id,
    });
    expect(
      JSON.stringify(attempt.assessments[0]?.assessment.judge?.custom),
    ).toBe(deep);
    const pass = await app.execute("runs.export-assessment", {
      runId,
      passId: `original_llm_${runId}`,
    });
    expect(JSON.stringify(pass.judgments[0]?.response)).toContain(deep);
  };
  await check();
  await app.close();
  app = await createApplication({ runtime, dataDirectory: snapshot });
  await check();
  expect(runtime.judge).toHaveBeenCalledTimes(1);
});
