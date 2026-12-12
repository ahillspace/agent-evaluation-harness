import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentSchema,
  jsonSchema,
  evaluatorSettingsSchema,
  judgeSchema,
  limitsSchema,
  researchSchema,
  jevProfileSettingsSchema,
  type BankRevision,
  type EvaluatorRevision,
  type RunRecord,
} from "../contracts.js";
import { Database } from "./database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "aeh-storage-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(join(directory, "catalog.sqlite"));
  cleanups.push(async () => db.close());
  return db;
}

const bank: BankRevision = {
  id: "bankrev1",
  bankId: "bank1",
  number: 1,
  createdAt: "2026-10-03T00:00:00Z",
  name: "Bank",
  questions: [{ id: "q1", text: "Question", expected: 42, tags: [] }],
  digest: "bank-digest",
};
const evaluator: EvaluatorRevision = {
  id: "eval1",
  bankId: "bank1",
  number: 1,
  createdAt: bank.createdAt,
  name: "Default",
  settings: evaluatorSettingsSchema.parse({}),
  digest: "evaluator-digest",
};
function run(id: string): RunRecord {
  return {
    id,
    name: id,
    createdAt: bank.createdAt,
    updatedAt: bank.createdAt,
    status: "queued",
    intent: "run",
    manifest: {
      bank,
      evaluator,
      agent: agentSchema.parse({ harness: "codex", model: "fixture" }),
      questions: bank.questions,
      repetitions: 1,
      judge: judgeSchema.parse({}),
      limits: limitsSchema.parse({}),
      digest: "manifest-digest",
    },
  };
}

describe("typed durable records", () => {
  it("freezes canonical target configuration in blueprints", async () => {
    const db = await setup();
    const blueprint = db.insert("blueprint", {
      id: "external",
      name: "Endpoint",
      createdAt: bank.createdAt,
      target: {
        kind: "external",
        adapterId: "http",
        adapterVersion: 1,
        name: "Endpoint",
        configuration: { endpoint: "https://example.com" },
      },
      repetitions: 1,
      limits: limitsSchema.parse({}),
      judge: judgeSchema.parse({}),
    });
    expect(() =>
      db.update("blueprint", {
        ...blueprint,
        agent: undefined,
        target: {
          kind: "external",
          adapterId: "http",
          adapterVersion: 1,
          name: "Changed",
          configuration: {},
        },
      }),
    ).toThrow("immutable");
  });
  it("migrates version 1 catalogs without changing evidence or idempotency records", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-migration-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const filename = join(directory, "catalog.sqlite");
    const old = new DatabaseSync(filename);
    old.exec(`CREATE TABLE records(kind TEXT NOT NULL CHECK(kind IN ('run')),id TEXT NOT NULL,value TEXT NOT NULL,immutable INTEGER NOT NULL DEFAULT 0,ordinal INTEGER PRIMARY KEY AUTOINCREMENT,UNIQUE(kind,id));
      CREATE TABLE idempotency(key TEXT PRIMARY KEY, hash TEXT NOT NULL, kind TEXT NOT NULL,record_id TEXT NOT NULL,FOREIGN KEY(kind,record_id) REFERENCES records(kind,id)); PRAGMA user_version=1;`);
    const original = JSON.stringify(run("old"));
    old
      .prepare("INSERT INTO records(kind,id,value) VALUES('run','old',?)")
      .run(original);
    old.exec("INSERT INTO idempotency VALUES('old-key','hash','run','old')");
    old.close();
    const db = new Database(filename);
    cleanups.push(async () => db.close());
    expect(db.require("run", "old")).toEqual(run("old"));
    expect(db.idempotent("old-key", "hash")).toEqual({
      kind: "run",
      id: "old",
    });
    const revision = db.insert("jevProfile", {
      id: "jp1",
      bankId: "bank1",
      number: 1,
      name: "Jev",
      createdAt: bank.createdAt,
      settings: jevProfileSettingsSchema.parse({}),
      digest: "digest",
    });
    expect(() =>
      db.update("jevProfile", { ...revision, name: "Changed" }),
    ).toThrow();
    const raw = new DatabaseSync(filename);
    expect(
      raw.prepare("SELECT value FROM records WHERE id='old'").get()?.value,
    ).toBe(original);
    expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
    raw.close();
  });
  it("preserves version 2 record bytes while installing target immutability", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-target-migration-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const filename = join(directory, "catalog.sqlite");
    const seed = new Database(filename);
    seed.insert("run", run("legacy"));
    seed.close();
    const raw = new DatabaseSync(filename);
    raw.exec("PRAGMA user_version=2");
    const before = raw
      .prepare("SELECT value FROM records WHERE id='legacy'")
      .get()?.value;
    raw.close();
    const upgraded = new Database(filename);
    expect(upgraded.require("run", "legacy").manifest).toHaveProperty("agent");
    upgraded.close();
    const after = new DatabaseSync(filename);
    expect(
      after.prepare("SELECT value FROM records WHERE id='legacy'").get()?.value,
    ).toBe(before);
    expect(after.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
    after.close();
  });
  it("projects score and researcher summaries without returning raw evidence", async () => {
    const db = await setup();
    const payload = "private-evidence-" + "x".repeat(100_000);
    const assessment = {
      resultId: "result1",
      attemptId: "attempt1",
      deterministic: {
        status: "correct" as const,
        explanation: "e".repeat(1000),
        details: { payload },
      },
      judge: {
        verdict: true,
        explanation: "j".repeat(1000),
        custom: { payload },
      },
    };
    db.insert("assessment", {
      ...assessment,
      id: "assessment1",
      runId: "run1",
    });
    db.insert("scoreSet", {
      id: "scores1",
      runId: "run1",
      evaluator,
      createdAt: bank.createdAt,
      kind: "original",
      published: true,
      assessments: [assessment],
    });
    const summaries = db.scoreSetSummaries("run1");
    expect(JSON.stringify(summaries)).not.toContain("private-evidence-");
    expect(
      summaries[0]?.assessments[0]?.deterministic.explanation,
    ).toHaveLength(300);
    expect(summaries[0]?.evaluator).not.toHaveProperty("settings");
    expect(db.assessmentSummaries("run1")[0]?.judge?.explanation).toHaveLength(
      300,
    );
    expect(
      db.attemptAssessments("run1", "attempt1")[0]?.assessment.deterministic
        .details,
    ).toEqual({ payload });
    const configuration = researchSchema.parse({
      baseline: { bankRevisionId: bank.id, agent: run("run1").manifest.agent },
      researcher: run("run1").manifest.agent,
      objective: "Improve accuracy",
    });
    db.insert("research", {
      id: "research1",
      name: "Research",
      createdAt: bank.createdAt,
      updatedAt: bank.createdAt,
      status: "completed",
      intent: "run",
      configuration,
      baselineRunId: "run1",
      currentRunId: "run1",
      bestRunId: "run1",
      runIds: ["run1"],
      phase: "finished",
      pendingTurn: { input: payload, startedAt: bank.createdAt },
      turns: [
        {
          input: payload,
          createdAt: bank.createdAt,
          output: {
            conversationId: "provider",
            message: "m".repeat(5000),
            transcript: { payload },
            decision: "stop",
          },
        },
      ],
    });
    const summary = db.researchSummary("research1");
    expect(JSON.stringify(summary)).not.toContain("private-evidence-");
    expect(summary.turns[0]?.output.message).toHaveLength(1000);
    expect(summary.turns[0]?.output.decision).toBe("stop");
    expect(
      db.require("research", "research1").turns[0]?.output.transcript,
    ).toEqual({ payload });
  });
  it("projects observation metadata without loading sealed answer payloads", async () => {
    const db = await setup();
    db.insert("attempt", {
      id: "attempt1",
      runId: "run1",
      resultId: "result1",
      number: 1,
      startedAt: bank.createdAt,
      status: "completed",
      output: {
        answer: 42,
        text: "private-detail-marker",
        transcript: [{ text: "large-transcript-marker" }],
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    });
    const summaries = db.attemptSummaries("run1");
    expect(summaries[0]?.usage?.inputTokens).toBe(10);
    expect(summaries[0]?.hasOutput).toBe(true);
    expect(JSON.stringify(summaries)).not.toContain("marker");
    db.append({
      runId: "run1",
      attemptId: "attempt1",
      type: "tool.completed",
      message: "x".repeat(2000),
      data: { detail: "full-event-marker" },
    });
    db.append({
      runId: "run1",
      attemptId: "attempt2",
      type: "tool.completed",
      message: "Other attempt",
    });
    const events = db.events({ runId: "run1" }, 0, { limit: 1, summary: true });
    expect(events).toHaveLength(1);
    expect(events[0]?.message.length).toBe(1000);
    expect(events[0]?.data).toBeUndefined();
    const full = db.events({ runId: "run1", attemptId: "attempt1" });
    expect(full).toHaveLength(1);
    expect(full[0]?.data).toEqual({ detail: "full-event-marker" });
  });
  it("records its schema version and refuses a newer catalog", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-schema-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "catalog.sqlite");
    new Database(path).close();
    const raw = new DatabaseSync(path);
    try {
      expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(7);
      raw.exec("PRAGMA user_version=8");
    } finally {
      raw.close();
    }
    expect(() => new Database(path)).toThrow("newer application");
  });
  it("migrates the v6 finding guard without rewriting the finding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-finding-guard-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "catalog.sqlite");
    const seed = new Database(path);
    seed.insert("bankFinding", {
      id: "finding",
      title: "Review",
      note: "",
      createdAt: bank.createdAt,
      bankId: bank.bankId,
      bankRevisionId: bank.id,
      questionId: "q1",
      kind: "reference",
      status: "open",
    });
    seed.close();
    const raw = new DatabaseSync(path);
    const bytes = () =>
      raw.prepare("SELECT value FROM records WHERE id='finding'").get()?.value;
    try {
      raw.exec(`PRAGMA user_version=6;
        DROP TRIGGER immutable_bankFinding_fields;
        CREATE TRIGGER immutable_bankFinding_fields BEFORE UPDATE ON records
        WHEN OLD.kind='bankFinding' AND json_extract(OLD.value,'$.title') IS NOT json_extract(NEW.value,'$.title')
        BEGIN SELECT RAISE(ABORT,'Immutable title.'); END;`);
      const before = bytes();
      const db = new Database(path);
      cleanups.push(async () => db.close());
      expect(bytes()).toBe(before);
      const finding = db.require("bankFinding", "finding");
      expect(() =>
        db.update("bankFinding", { ...finding, attemptId: "late" }),
      ).toThrow(/immutable/i);
      db.update("bankFinding", { ...finding, status: "dismissed" });
    } finally {
      raw.close();
    }
  });
  it("keeps SQLite's primary error when a failed write already rolled back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-rollback-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "catalog.sqlite");
    const db = new Database(path);
    cleanups.push(async () => db.close());
    const raw = new DatabaseSync(path);
    try {
      raw.exec(`CREATE TRIGGER abort_write BEFORE INSERT ON records
        WHEN NEW.id='second' BEGIN SELECT RAISE(ROLLBACK,'write failed'); END;`);
    } finally {
      raw.close();
    }
    expect(() =>
      db.transaction(() => {
        db.insert("run", run("first"));
        db.insert("run", run("second"));
      }),
    ).toThrow("write failed");
    expect(db.count("run")).toBe(0);
    db.transaction(() => db.insert("run", run("next")));
  });
  it("protects published revisions even when a caller omits the immutable flag", async () => {
    const db = await setup();
    db.insert("bankRevision", bank);
    db.insert("evaluator", evaluator);
    expect(() =>
      db.update("bankRevision", { ...bank, name: "Changed" }),
    ).toThrow();
    expect(() =>
      db.update("evaluator", { ...evaluator, name: "Changed" }),
    ).toThrow();
  });

  it("allows lifecycle changes while freezing manifests and completed evidence", async () => {
    const db = await setup();
    const initial = run("run1");
    db.insert("run", initial);
    db.update("run", { ...initial, status: "running" });
    expect(() =>
      db.update("run", {
        ...initial,
        manifest: { ...initial.manifest, repetitions: 2 },
      }),
    ).toThrow();
    const attempt = {
      id: "attempt1",
      runId: initial.id,
      resultId: "result1",
      number: 1,
      startedAt: bank.createdAt,
      status: "completed" as const,
      output: { answer: 42, text: "42" },
      evidenceHash: "sealed",
    };
    db.insert("attempt", attempt);
    expect(() =>
      db.update("attempt", { ...attempt, output: { answer: 43, text: "43" } }),
    ).toThrow();
    expect(db.require("attempt", attempt.id).output?.answer).toBe(42);
  });

  it("filters and paginates records in storage without loading unrelated runs", async () => {
    const db = await setup();
    for (let index = 0; index < 6; index++) {
      db.insert("result", {
        id: `result${index}`,
        runId: index < 4 ? "run1" : "run2",
        questionId: "q1",
        repetition: index + 1,
        status: index % 2 ? "completed" : "pending",
        attemptIds: [],
      });
    }
    expect(
      db
        .list("result", { runId: "run1", limit: 2, offset: 1 })
        .map((row) => row.id),
    ).toEqual(["result1", "result2"]);
    expect(
      db
        .list("result", { runId: "run1", status: ["pending"] })
        .map((row) => row.id),
    ).toEqual(["result0", "result2"]);
    expect(
      db
        .list("result", { runId: "run2", descending: true })
        .map((row) => row.id),
    ).toEqual(["result5", "result4"]);
    expect(db.count("result")).toBe(6);
    expect(db.count("result", { runId: "run1", status: "pending" })).toBe(2);
    expect(db.count("result", { runId: [] })).toBe(0);
  });

  it("rolls back records and idempotency together when a command fails", async () => {
    const db = await setup();
    expect(() =>
      db.transaction(() => {
        db.insert("run", run("run1"));
        db.remember("launch", "digest", "run", "run1");
        throw new Error("Failed command");
      }),
    ).toThrow("Failed command");
    expect(db.get("run", "run1")).toBeUndefined();
    expect(db.idempotent("launch", "digest")).toBeUndefined();
  });
});

it("projects known usage from failed attempts without inventing zero usage", async () => {
  const db = await setup();
  db.insert("attempt", {
    id: "failed",
    runId: "run",
    resultId: "result",
    number: 1,
    startedAt: bank.createdAt,
    status: "failed",
    failure: {
      code: "target_failure",
      classification: {
        category: "rate-limit",
        transient: true,
        retrySafety: "unknown",
        usage: { inputTokens: 12, outputTokens: 3 },
      },
    },
  });
  expect(db.attemptSummaries("run")[0]?.usage).toEqual({
    inputTokens: 12,
    outputTokens: 3,
  });
});

it("keeps an opaque workspace identity across reopening and catalog changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aeh-identity-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "catalog.sqlite"),
    first = new Database(file);
  const identity = first.workspaceId();
  first.insert("bankRevision", bank);
  first.close();
  const reopened = new Database(file),
    other = new Database(join(directory, "other.sqlite"));
  try {
    expect(reopened.workspaceId()).toBe(identity);
    expect(other.workspaceId()).not.toBe(identity);
    expect(identity).toMatch(/^workspace_/);
  } finally {
    reopened.close();
    other.close();
  }
});
it("projects original judge requests as pending until their assessment is recorded", async () => {
  const db = await setup();
  db.append({
    runId: "run",
    attemptId: "attempt",
    type: "judge.request",
    message: "Requested",
    data: {},
  });
  expect(db.originalJudgeUsage("run")).toEqual([{ pending: true }]);
  db.insert("assessment", {
    id: "assessment",
    runId: "run",
    resultId: "result",
    attemptId: "attempt",
    deterministic: { status: "correct", explanation: "Matched" },
    judge: { verdict: true, usage: { inputTokens: 5, outputTokens: 2 } },
  });
  expect(db.originalJudgeUsage("run")).toEqual([
    { pending: false, usage: { inputTokens: 5, outputTokens: 2 } },
  ]);
});

it("distinguishes a pending saved judgment from completed abstentions with unreported usage", async () => {
  const db = await setup();
  db.insert("assessmentPass", {
    id: "pass",
    runId: "run",
    name: "Judge",
    source: "llm",
    status: "running",
    createdAt: bank.createdAt,
    basis: {
      bankRevisionId: bank.id,
      evaluatorRevisionId: evaluator.id,
      eligibleResultIds: ["r1", "r2", "r3"],
      excludedResultIds: [],
      referenceHash: "hash",
    },
    configuration: {
      judge: judgeSchema.parse({
        enabled: true,
        agent: { harness: "codex", model: "fixture" },
      }),
    },
    judgments: [
      {
        resultId: "r1",
        judgmentId: "j1",
        status: "unjudged",
        explanation: "Abstained",
        response: { verdict: null },
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0.2 },
      },
      {
        resultId: "r2",
        judgmentId: "j2",
        status: "unjudged",
        explanation: "Pending",
        request: {},
      },
      {
        resultId: "r3",
        judgmentId: "j3",
        status: "correct",
        explanation: "Correct",
        usage: { inputTokens: 10, outputTokens: 0 },
      },
    ],
    coverage: {
      eligible: 3,
      answered: 3,
      judged: 1,
      correct: 1,
      incorrect: 0,
      unjudged: 2,
      errors: 0,
      excluded: 0,
      reviewed: 0,
      overridden: 0,
    },
    accuracy: 1,
    judgedAccuracy: 1,
  });
  expect(db.passJudgeUsage("run")).toEqual([
    { judgmentId: "j1", pending: false, usage: { costUsd: 0.2 } },
    { judgmentId: "j2", pending: true },
    {
      judgmentId: "j3",
      pending: false,
      usage: { inputTokens: 10, outputTokens: 0 },
    },
  ]);
});
it("recovers only matching sealed usage breakdowns and caches settled projections", async () => {
  const db = await setup();
  const usageRun = db.insert("run", run("usage-run"));
  for (const [id, raw] of Object.entries({
    good: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 60 },
    mismatch: { input_tokens: 101, output_tokens: 20, cached_input_tokens: 60 },
    malformed: {
      input_tokens: 100,
      output_tokens: 20,
      cached_input_tokens: 200,
    },
    absent: { input_tokens: 100, output_tokens: 20 },
  })) {
    db.insert("attempt", {
      id,
      runId: "usage-run",
      resultId: id,
      number: 1,
      startedAt: bank.createdAt,
      status: "completed",
      output: {
        answer: 42,
        text: "42",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    });
    db.append({
      runId: "usage-run",
      attemptId: id,
      type: "usage",
      message: "Usage",
      data: jsonSchema.parse(raw),
    });
  }
  for (const id of ["no-events", "duplicate"]) {
    db.insert("attempt", {
      id,
      runId: "usage-run",
      resultId: id,
      number: 1,
      startedAt: bank.createdAt,
      status: "completed",
      output: {
        answer: 42,
        text: "42",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    });
  }
  for (let i = 0; i < 2; i++)
    db.append({
      runId: "usage-run",
      attemptId: "duplicate",
      type: "usage",
      message: "Usage",
      data: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 60 },
    });
  const { UsageProjection } =
    await import("../application/usage-projection.js");
  const { HarnessUsage } = await import("../runtime/usage.js");
  let calls = 0;
  const projection = new UsageProjection(db, (harness, events) => {
    calls++;
    const usage = new HarnessUsage(harness);
    for (const event of events) usage.add(event);
    return usage.value();
  });
  expect(
    projection.attempts(usageRun).map((a) => a.usage?.cachedInputTokens),
  ).toEqual([60, undefined, undefined, undefined, undefined, undefined]);
  projection.attempts(usageRun);
  expect(calls).toBe(6);
  expect(db.require("attempt", "good").output?.usage).toEqual({
    inputTokens: 100,
    outputTokens: 20,
  });
});

it("bounds historical usage event projection and excludes unrelated large events", async () => {
  const db = await setup();
  db.append({
    runId: "run",
    attemptId: "attempt",
    type: "message",
    message: "Large transcript",
    data: { text: "x".repeat(20000) },
  });
  db.append({
    runId: "run",
    attemptId: "attempt",
    type: "usage",
    message: "Usage",
    data: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 60 },
  });
  expect(db.attemptUsageEvents("attempt")).toEqual([
    { input_tokens: 100, output_tokens: 20, cached_input_tokens: 60 },
  ]);
  db.append({
    runId: "run",
    attemptId: "attempt",
    type: "usage",
    message: "Oversized",
    data: { text: "x".repeat(1048576) },
  });
  expect(db.attemptUsageEvents("attempt")).toBeUndefined();
});

it("reads one attempt's sealed transcript from its answer or failure evidence", async () => {
  const db = await setup();
  db.insert("run", run("transcript-run"));
  const attempt = {
    runId: "transcript-run",
    number: 1,
    startedAt: bank.createdAt,
  };
  db.insert("attempt", {
    ...attempt,
    id: "answered",
    resultId: "r1",
    status: "completed",
    output: { answer: 42, text: "42", transcript: [{ type: "result" }] },
  });
  db.insert("attempt", {
    ...attempt,
    id: "failed",
    resultId: "r2",
    status: "failed",
    failure: { code: "target_failed", transport: { transcript: ["line"] } },
  });
  db.insert("attempt", {
    ...attempt,
    id: "bare",
    resultId: "r3",
    status: "interrupted",
  });
  expect(db.attemptTranscript("answered")).toEqual([{ type: "result" }]);
  expect(db.attemptTranscript("failed")).toEqual(["line"]);
  expect(db.attemptTranscript("bare")).toBeUndefined();
  expect(db.attemptTranscript("unknown")).toBeUndefined();
});

it("recovers active legacy runs without reordering frozen manifest bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aeh-recovery-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "workspace.sqlite");
  const legacy = new DatabaseSync(path);
  const initial = { ...run("legacy"), status: "running" };
  legacy.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,immutable INTEGER NOT NULL DEFAULT 0,ordinal INTEGER PRIMARY KEY AUTOINCREMENT,UNIQUE(kind,id)); PRAGMA user_version=1",
  );
  legacy
    .prepare("INSERT INTO records(kind,id,value) VALUES('run','legacy',?)")
    .run(JSON.stringify(initial));
  legacy.close();
  const { createApplication } = await import("../application/application.js");
  const { fixtureRuntime } =
    await import("../../tests/fixtures/application.js");
  for (let n = 0; n < 2; n++) {
    const app = await createApplication({
      dataDirectory: directory,
      runtime: fixtureRuntime(),
    });
    try {
      expect(
        (await app.execute("runs.get", { runId: "legacy" })).run.status,
      ).toBe("halted");
    } finally {
      await app.close();
    }
  }
  const check = new DatabaseSync(path);
  try {
    expect(
      check
        .prepare(
          "SELECT value -> '$.manifest' AS manifest FROM records WHERE kind='run'",
        )
        .get()?.manifest,
    ).toBe(JSON.stringify(initial.manifest));
  } finally {
    check.close();
  }
  const db = new Database(path);
  cleanups.push(async () => db.close());
  const saved = db.require("run", "legacy");
  expect(() =>
    db.update("run", {
      ...saved,
      manifest: { ...saved.manifest, repetitions: 2 },
    }),
  ).toThrow(/immutable/i);
});

it("upgrades v5 guards for all settled attempts and reference-bearing score sets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aeh-guards-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "workspace.sqlite");
  new Database(path).close();
  const legacy = new DatabaseSync(path);
  legacy.exec(
    "PRAGMA user_version=5; DROP TRIGGER IF EXISTS settled_attempts_are_sealed; DROP TRIGGER IF EXISTS score_sets_are_sealed;",
  );
  const preview = {
    id: "rescore",
    runId: "run",
    evaluator,
    createdAt: bank.createdAt,
    kind: "rescore" as const,
    referenceBank: bank,
    assessments: [],
    published: false,
  };
  legacy
    .prepare("INSERT INTO records(kind,id,value) VALUES('scoreSet',?,?)")
    .run(preview.id, JSON.stringify(preview));
  legacy.close();
  const db = new Database(path);
  cleanups.push(async () => db.close());
  for (const status of ["failed", "interrupted"] as const) {
    const active = db.insert("attempt", {
      id: status,
      runId: "run",
      resultId: "r",
      number: 1,
      startedAt: bank.createdAt,
      status: "running",
    });
    const saved = db.update("attempt", {
      ...active,
      status,
      failure: { code: "target_failure", transport: { raw: "original" } },
    });
    expect(() =>
      db.update("attempt", { ...saved, failure: { code: "changed" } }),
    ).toThrow(/immutable/i);
    expect(() => db.update("attempt", { ...saved, status: "running" })).toThrow(
      /immutable/i,
    );
  }
  expect(() =>
    db.update("scoreSet", { ...preview, referenceBank: undefined }),
  ).toThrow(/immutable/i);
  const published = db.update("scoreSet", { ...preview, published: true });
  expect(() =>
    db.update("scoreSet", {
      ...published,
      referenceBank: { ...bank, questions: [] },
    }),
  ).toThrow(/immutable/i);
  expect(() => db.update("scoreSet", preview)).toThrow(/unpublished/i);
  expect(db.require("scoreSet", preview.id)).toEqual(published);
});
