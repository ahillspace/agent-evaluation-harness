import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConfig,
  RuntimePort,
  RunView,
  BankRevision,
  EvaluatorDraft,
  EvaluatorRevision,
} from "../contracts.js";
import { createApplication } from "./application.js";
import { Database } from "../storage/database.js";
import { digest } from "../domain/identity.js";

function runtime(execute?: RuntimePort["execute"]): RuntimePort {
  return fixtureRuntime(execute ? { execute } : {});
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup(port = runtime()) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const app = await createApplication({
    dataDirectory: directory,
    runtime: port,
  });
  cleanups.push(() => app.close());
  const bank = (await app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q1", text: "What is the answer?", expected: 42 }],
  })) as BankRevision;
  return { app, bank, directory };
}
describe("shared application", () => {
  it("separates connection startup from answer time and preserves the full duration", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(t);
    try {
      let invocations = 0;
      const { app, bank } = await setup(
        runtime(async (input) => {
          if (++invocations === 1) {
            input.onEvent({
              type: "runtime.waiting",
              message: "Waiting for a connection.",
            });
            vi.setSystemTime(t + 180_000);
            input.onEvent({
              type: "conversation.created",
              message: "Provider conversation established.",
            });
            vi.setSystemTime(t + 186_000);
          } else {
            // A historical attempt without a conversation timestamp cannot supply this metric.
            vi.setSystemTime(t + 200_000);
          }
          return { answer: 42, text: "42" };
        }),
      );
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
        repetitions: 2,
        limits: { concurrency: 1 },
      });
      await app.waitForIdle();
      const view = await app.execute("runs.observe", { runId: run.id });
      expect(view.performance).toMatchObject({
        durationMs: 200_000,
        answerLatencyMs: { average: 100_000, maximum: 186_000 },
        answerAfterStartupMs: { average: 6_000, maximum: 6_000, measured: 1 },
      });
      expect(view.attempts.map((a) => a.answerAfterStartupMs)).toEqual([
        6_000,
        undefined,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("calibrates positive and negative examples before evaluator publication", async () => {
    const { app, bank } = await setup();
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Calibrated",
      settings: {
        calibrationExamples: [
          {
            id: "positive",
            questionId: "q1",
            answer: 42,
            expectedStatus: "correct",
          },
          {
            id: "negative",
            questionId: "q1",
            answer: 43,
            expectedStatus: "incorrect",
          },
        ],
      },
    });
    const report = await app.execute("evaluators.calibrate", {
      draftId: draft.id,
    });
    expect(report).toMatchObject({
      bankRevisionId: bank.id,
      total: 2,
      passed: 2,
    });
    const published = await app.execute("evaluators.publish", {
      draftId: draft.id,
    });
    expect(published.calibration).toEqual(report);
    const permissive = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Too permissive",
      settings: { ...draft.settings, absoluteTolerance: 10 },
    });
    await expect(
      app.execute("evaluators.publish", { draftId: permissive.id }),
    ).rejects.toThrow(/calibration/i);
    const detail = await app.execute("banks.get", { bankId: bank.bankId });
    expect(detail.evaluatorRevisions).toHaveLength(2);
    const run = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      evaluatorRevisionId: published.id,
      agent,
    });
    await app.waitForIdle();
    const observed = await app.execute("runs.observe", { runId: run.run.id });
    expect(observed.scoreSets[0]?.evaluator.calibration).toEqual({
      bankRevisionId: bank.id,
      total: 2,
      passed: 2,
    });
    expect(observed.scoreSets[0]?.evaluator.calibration).not.toHaveProperty(
      "results",
    );
  });
  it("checks calibration against the latest bank and rejects unknown example questions", async () => {
    const { app, bank } = await setup();
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Old example",
      settings: {
        calibrationExamples: [
          {
            id: "known",
            questionId: "q1",
            answer: 42,
            expectedStatus: "correct",
          },
        ],
      },
    });
    await app.execute("banks.revise", {
      bankId: bank.bankId,
      name: bank.name,
      questions: bank.questions.map((q) => ({ ...q, expected: 43 })),
    });
    await expect(
      app.execute("evaluators.publish", { draftId: draft.id }),
    ).rejects.toThrow(/calibration/i);
    const bad = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Unknown question",
      settings: {
        calibrationExamples: [
          {
            id: "missing",
            questionId: "absent",
            answer: 42,
            expectedStatus: "correct",
          },
        ],
      },
    });
    await expect(
      app.execute("evaluators.calibrate", { draftId: bad.id }),
    ).rejects.toThrow(/unknown question/i);
  });
  it("rejects publication when reference revisions change during calibration", async () => {
    const { app, bank } = await setup();
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Concurrent calibration",
      settings: {
        calibrationExamples: [
          {
            id: "known",
            questionId: "q1",
            answer: 42,
            expectedStatus: "correct",
          },
        ],
      },
    });
    const publication = app.execute("evaluators.publish", {
      draftId: draft.id,
    });
    const rejected = expect(publication).rejects.toThrow(
      /changed during calibration/i,
    );
    await app.execute("banks.revise", {
      bankId: bank.bankId,
      name: bank.name,
      questions: bank.questions,
    });
    await rejected;
    expect(
      (await app.execute("banks.get", { bankId: bank.bankId }))
        .evaluatorRevisions,
    ).toHaveLength(1);
  });
  it("rejects malformed typed references before publication", async () => {
    const { app, bank } = await setup();
    const invalid = [
      {
        id: "bad",
        text: "Count",
        expected: {
          type: "table",
          columns: [{ name: "count", type: "integer", nullable: false }],
          rows: [{ count: "not an integer" }],
        },
      },
    ];
    await expect(
      app.execute("banks.create", { name: "Invalid", questions: invalid }),
    ).rejects.toThrow(/bad|reference|integer|row/i);
    await expect(
      app.execute("banks.revise", {
        bankId: bank.bankId,
        name: bank.name,
        questions: invalid,
      }),
    ).rejects.toThrow(/bad|reference|integer|row/i);
    const detail = await app.execute("banks.get", { bankId: bank.bankId });
    expect(detail.revisions).toHaveLength(1);
  });
  it("rejects unknown question override IDs before publication", async () => {
    const { app, bank } = await setup();
    const settings = { questionOverrides: { typo: { absoluteTolerance: 1 } } };
    await expect(
      app.execute("banks.create", {
        name: "Bad override",
        questions: bank.questions,
        evaluator: settings,
      }),
    ).rejects.toThrow(/unknown question/i);
    const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
      bankId: bank.bankId,
      name: "Typo",
      settings,
    });
    await expect(
      app.execute("evaluators.publish", { draftId: draft.id }),
    ).rejects.toThrow(/unknown question/i);
  });
  it("rescoring explicitly selects corrected references without changing target evidence", async () => {
    const { app, bank } = await setup(
      runtime(async () => ({ answer: 43, text: "43" })),
    );
    const launched = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const before = await app.execute("runs.get", { runId: launched.run.id });
    const corrected = await app.execute("banks.revise", {
      bankId: bank.bankId,
      name: bank.name,
      questions: bank.questions.map((q) => ({ ...q, expected: 43 })),
    });
    const evaluatorId = before.run.manifest.evaluator.id;
    const frozen = await app.execute("runs.rescore", {
      runId: launched.run.id,
      evaluatorRevisionId: evaluatorId,
    });
    expect(frozen.assessments[0]?.deterministic.status).toBe("incorrect");
    const scores = await app.execute("runs.rescore", {
      runId: launched.run.id,
      evaluatorRevisionId: evaluatorId,
      bankRevisionId: corrected.id,
      publish: true,
    });
    expect(scores.assessments[0]?.deterministic.status).toBe("correct");
    expect(scores.referenceBank).toEqual(corrected);
    const after = await app.execute("runs.get", { runId: launched.run.id });
    expect(after.run.manifest).toEqual(before.run.manifest);
    expect(after.attempts).toEqual(before.attempts);
    expect(
      after.scoreSets.find((s) => s.id === scores.id)?.referenceBank,
    ).not.toHaveProperty("questions");
    const second = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const comparison = await app.execute("runs.compare", {
      runIds: [launched.run.id, second.run.id],
      evaluatorRevisionId: evaluatorId,
    });
    expect(comparison.comparable).toBe(false);
    expect(comparison.rows[0]?.questionDigest).not.toBe(
      comparison.rows[1]?.questionDigest,
    );
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Preview corrected",
      settings: {},
    });
    const preview = await app.execute("evaluators.preview", {
      draftId: draft.id,
      runIds: [launched.run.id],
      bankRevisionId: corrected.id,
    });
    expect(preview.runs[0]?.rows[0]).toMatchObject({
      expected: 43,
      after: { status: "correct" },
    });
    const other = await app.execute("banks.create", {
      name: "Other",
      questions: corrected.questions,
    });
    await expect(
      app.execute("runs.rescore", {
        runId: launched.run.id,
        evaluatorRevisionId: evaluatorId,
        bankRevisionId: other.id,
      }),
    ).rejects.toThrow(/different question bank/i);
    const changed = await app.execute("banks.revise", {
      bankId: bank.bankId,
      name: bank.name,
      questions: corrected.questions.map((q) => ({
        ...q,
        text: "Different task",
      })),
    });
    await expect(
      app.execute("runs.rescore", {
        runId: launched.run.id,
        evaluatorRevisionId: evaluatorId,
        bankRevisionId: changed.id,
      }),
    ).rejects.toThrow(/question|context/i);
  });
  it("excludes contested references from accuracy while reporting their coverage", async () => {
    const { app, bank } = await setup();
    const draft = await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Reference under review",
      settings: {
        referenceDisposition: "needs_review",
        referenceNote: "Source scope is disputed",
      },
    });
    const evaluator = await app.execute("evaluators.publish", {
      draftId: draft.id,
      activate: true,
    });
    const launched = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      evaluatorRevisionId: evaluator.id,
      agent,
    });
    await app.waitForIdle();
    const list = await app.execute("runs.list", {});
    expect(list.runs[0]).toMatchObject({
      unscorable: 1,
      graded: 0,
      accuracy: null,
    });
    const second = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const comparison = await app.execute("runs.compare", {
      runIds: [launched.run.id, second.run.id],
    });
    expect(comparison.rows[0]).toMatchObject({
      unscorable: 1,
      graded: 0,
      accuracy: null,
    });
    expect(comparison.comparable).toBe(false);
  });
  it("keeps the historical public boundary when a stored revision has no answer format", async () => {
    let received: unknown;
    const port = runtime(async (input) => {
      received = input.question;
      return { answer: [{ count: 3 }], text: "3" };
    });
    const { app, bank, directory } = await setup(port);
    const questions: BankRevision["questions"] = [
      {
        id: "legacy",
        text: "Count",
        tags: [],
        expected: {
          type: "table",
          columns: [{ name: "count", type: "integer" }],
          rows: [{ count: 3 }],
        },
      },
    ];
    const legacy = {
      ...bank,
      id: "legacy-published-bank",
      number: 2,
      questions,
      digest: digest(questions),
    };
    const db = new Database(join(directory, "workspace.sqlite"));
    db.insert("bankRevision", legacy);
    db.close();
    const launched = await app.execute("runs.launch", {
      bankRevisionId: legacy.id,
      agent,
    });
    await app.waitForIdle();
    expect(received).not.toHaveProperty("answerFormat");
    expect(launched.run.manifest.bank).toEqual(legacy);
    expect(
      (await app.execute("banks.export", { bankRevisionId: legacy.id }))
        .questions,
    ).toEqual(questions);
  });
  it("freezes a public table format at bank publication and sends no reference values to the target", async () => {
    let received: unknown;
    const port = runtime(async (input) => {
      received = input.question;
      return { answer: [{ country: "A", invoices: 3 }], text: "Done" };
    });
    const { app } = await setup(port);
    const bank = await app.execute("banks.create", {
      name: "Public table format",
      questions: [
        {
          id: "table",
          text: "Count invoices per country",
          expected: {
            type: "table",
            columns: [
              { name: "country", type: "string", nullable: false },
              { name: "invoices", type: "integer", nullable: false },
            ],
            rows: [{ country: "PRIVATE_REFERENCE_COUNTRY", invoices: 99 }],
            ordered: true,
          },
        },
      ],
    });
    expect(bank.questions[0]?.answerFormat).toEqual({
      type: "table",
      columns: [
        { name: "country", type: "string", nullable: true },
        { name: "invoices", type: "integer", nullable: true },
      ],
    });
    const run = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    expect(received).toMatchObject({
      id: "table",
      answerFormat: bank.questions[0]?.answerFormat,
    });
    expect(JSON.stringify(received)).not.toMatch(
      /PRIVATE_REFERENCE|99|ordered|expected/,
    );
    const next = await app.execute("banks.revise", {
      bankId: bank.bankId,
      name: "New question",
      questions: [{ id: "table", text: "Answer", expected: 42 }],
    });
    expect(next.questions[0]?.answerFormat).toBeUndefined();
    const saved = await app.execute("runs.get", { runId: run.run.id });
    expect(saved.run.manifest.questions[0]?.answerFormat).toEqual(
      bank.questions[0]?.answerFormat,
    );
  });
  it("allows public nullability widening, preserves explicit restrictions, and rejects narrowing", async () => {
    const { app } = await setup();
    for (const nullable of [false, true]) {
      const bank = await app.execute("banks.create", {
        name: "Authored nullability",
        questions: [
          {
            id: "q",
            text: "List states",
            answerFormat: {
              type: "table",
              columns: [{ name: "state", type: "string", nullable }],
            },
            expected: {
              type: "table",
              columns: [{ name: "state", type: "string", nullable: false }],
              rows: [{ state: "CA" }],
            },
          },
        ],
      });
      expect(bank.questions[0]?.answerFormat).toMatchObject({
        columns: [{ nullable }],
      });
      expect(bank.questions[0]?.expected).toMatchObject({
        columns: [{ nullable: false }],
      });
      const next = await app.execute("banks.revise", {
        bankId: bank.bankId,
        name: "New derived revision",
        questions: [
          {
            id: "q",
            text: "List states",
            expected: bank.questions[0]!.expected,
          },
        ],
      });
      expect(next.questions[0]?.answerFormat).toMatchObject({
        columns: [{ nullable: true }],
      });
      const saved = await app.execute("banks.export", {
        bankRevisionId: bank.id,
      });
      expect(saved.questions[0]?.answerFormat).toMatchObject({
        columns: [{ nullable }],
      });
    }
    await expect(
      app.execute("banks.create", {
        name: "Narrowed nullability",
        questions: [
          {
            id: "q",
            text: "List states",
            answerFormat: {
              type: "table",
              columns: [{ name: "state", type: "string", nullable: false }],
            },
            expected: {
              type: "table",
              columns: [{ name: "state", type: "string", nullable: true }],
              rows: [{ state: null }],
            },
          },
        ],
      }),
    ).rejects.toThrow(/format.*reference|reference.*format/i);
  });
  it("rejects an explicit public format that conflicts with reference columns", async () => {
    const { app } = await setup();
    await expect(
      app.execute("banks.create", {
        name: "Conflicting format",
        questions: [
          {
            id: "q",
            text: "Count",
            answerFormat: {
              type: "table",
              columns: [{ name: "public_name", type: "integer" }],
            },
            expected: {
              type: "table",
              columns: [{ name: "different_name", type: "integer" }],
              rows: [{ different_name: 42 }],
            },
          },
        ],
      }),
    ).rejects.toThrow(/format.*reference|reference.*format/i);
  });
  it("drains admitted commands before releasing runtime resources and ownership", async () => {
    const port = runtime();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let runtimeClosed = false;
    port.saveConnection = async (input) => {
      entered();
      await gate;
      expect(runtimeClosed).toBe(false);
      return {
        id: "connection",
        name: input.name,
        provider: input.provider,
        settings: input.settings,
        credentialFields: [],
        hasCredentials: false,
      };
    };
    port.close = async () => {
      runtimeClosed = true;
    };
    const { app } = await setup(port);
    const saving = app.execute("connections.save", {
      name: "Connection",
      settings: {},
    });
    await started;
    const closing = app.close();
    expect(app.close()).toBe(closing);
    await expect(app.execute("workspace.get", {})).rejects.toThrow(/closed/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtimeClosed).toBe(false);
    release();
    await saving;
    await closing;
    expect(runtimeClosed).toBe(true);
  });
  it("keeps observation polls bounded and loads selected evidence through scoped reads", async () => {
    const payload = "large-evidence-" + "x".repeat(100_000);
    const { app, bank } = await setup(
      runtime(async ({ onEvent }) => {
        onEvent({
          type: "tool.completed",
          message: "Query completed.",
          data: { payload },
        });
        return {
          answer: 42,
          text: "42",
          transcript: { payload },
          usage: { inputTokens: 12, outputTokens: 3 },
        };
      }),
    );
    const created = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const snapshot = await app.execute("runs.get", { runId: created.run.id });
    const observation = await app.execute("runs.observe", {
      runId: created.run.id,
    });
    expect(JSON.stringify(snapshot)).not.toContain("large-evidence-");
    expect(JSON.stringify(observation).length).toBeLessThan(15_000);
    expect(observation.run).not.toHaveProperty("manifest");
    expect(snapshot.attempts[0]?.usage?.inputTokens).toBe(12);
    const attemptId = snapshot.attempts[0]!.id;
    const detail = await app.execute("runs.attempt", {
      runId: created.run.id,
      attemptId,
    });
    expect(detail.attempt.output?.transcript).toEqual({ payload });
    const events = await app.execute("runs.attempt-events", {
      runId: created.run.id,
      attemptId,
    });
    expect(
      events.events.some((event) =>
        JSON.stringify(event.data).includes("large-evidence-"),
      ),
    ).toBe(true);
    expect(
      (
        await app.execute("runs.attempt-events", {
          runId: created.run.id,
          attemptId,
          cursor: events.cursor,
        })
      ).events,
    ).toHaveLength(0);
  });
  it("keeps evaluator explanations behind explicit audited gold retrieval", async () => {
    const port = runtime();
    const sentinel = "PRIVATE_GOLD_SENTINEL";
    port.researcher = async (input) => {
      const initial = JSON.parse(input.message) as {
        baselineRun: { runId: string };
      };
      const evidence = await input.readEvidence({
        runId: initial.baselineRun.runId,
      });
      expect(JSON.stringify(evidence)).not.toContain(sentinel);
      const gold = await input.readEvidence({
        runId: initial.baselineRun.runId,
        includeGold: true,
      });
      expect(JSON.stringify(gold)).toContain(sentinel);
      return {
        conversationId: "conversation",
        message: "Done",
        decision: "stop",
      };
    };
    const { app } = await setup(port);
    const bank = await app.execute("banks.create", {
      name: "Private gold",
      questions: [
        { id: "q", text: "Answer the question.", expected: sentinel },
      ],
      evaluator: {
        mode: "custom",
        code: "return {verdict: true, explanation: input.expected};",
      },
    });
    const created = await app.execute("research.launch", {
      baseline: { bankRevisionId: bank.id, agent },
      researcher: agent,
      objective: "Improve accuracy.",
    });
    await app.waitForIdle();
    const session = await app.execute("research.get", {
      sessionId: created.session.id,
    });
    expect(session.session.status).toBe("completed");
    expect(
      session.events.filter(
        (event) => event.type === "research.gold.retrieved",
      ),
    ).toHaveLength(1);
  });
  it("releases ownership and closes runtime resources after startup and shutdown failures", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-errors-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const port = runtime();
    let closed = 0;
    port.close = async () => {
      closed++;
    };
    port.recover = async () => ({
      recovered: [],
      errors: ["Stale process cleanup failed."],
    });
    await expect(
      createApplication({ dataDirectory: directory, runtime: port }),
    ).rejects.toThrow(/cleanup/i);
    expect(closed).toBe(1);
    const brokenClose = runtime();
    brokenClose.close = async () => {
      throw new Error("Close failed.");
    };
    const app = await createApplication({
      dataDirectory: directory,
      runtime: brokenClose,
    });
    await expect(app.close()).rejects.toThrow(/cleanup/i);
    const recovered = await createApplication({
      dataDirectory: directory,
      runtime: runtime(),
    });
    await recovered.close();
  });
  it("stops admissions after infrastructure failure and preserves successful evidence", async () => {
    let calls = 0;
    const { app, bank } = await setup(
      runtime(async () => {
        calls++;
        if (calls === 2)
          throw Object.assign(new Error("Tableau MCP could not start."), {
            code: "infrastructure_failure",
          });
        return { answer: 42, text: "42" };
      }),
    );
    const run = (await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      repetitions: 4,
    })) as RunView;
    await app.waitForIdle();
    const view = (await app.execute("runs.get", {
      runId: run.run.id,
    })) as RunView;
    expect(view.run.status).toBe("failed");
    expect(view.run.error).toContain("Tableau MCP");
    expect(calls).toBe(2);
    expect(view.results.map((r) => r.status)).toEqual([
      "completed",
      "failed",
      "pending",
      "pending",
    ]);
    expect(view.scoreSets[0]?.assessments).toHaveLength(1);
    const listed = await app.execute("runs.list", {});
    expect(listed.runs.find((item) => item.id === run.run.id)).toMatchObject({
      completed: 1,
      failed: 1,
      total: 4,
      graded: 1,
      accuracy: 1,
    });
    const other = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const compared = await app.execute("runs.compare", {
      runIds: [run.run.id, other.run.id],
    });
    expect(compared.rows[0]?.assessmentPass?.judgedAccuracy).toBe(1);
    expect(compared.rows[0]).toMatchObject({
      completed: 1,
      failed: 1,
      total: 4,
      graded: 1,
      accuracy: 1,
    });
  });
  it("acknowledges pause after active work drains and ignores late provider events", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lateEvent: (() => void) | undefined;
    let count = 0;
    const { app, bank } = await setup(
      runtime(async (input) => {
        count++;
        if (count === 1) {
          input.onEvent({ type: "tool.started", message: "Query started." });
          lateEvent = () =>
            input.onEvent({ type: "tool.completed", message: "Stale event." });
          started();
          await gate;
        }
        return { answer: 42, text: "42" };
      }),
    );
    const run = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      repetitions: 2,
    });
    await entered;
    const pending = await app.execute("runs.control", {
      runId: run.run.id,
      action: "pause",
    });
    expect(pending.run.status).toBe("pausing");
    expect(pending.events.some((event) => event.type === "tool.started")).toBe(
      true,
    );
    release();
    await app.waitForIdle();
    const paused = await app.execute("runs.get", { runId: run.run.id });
    expect(paused.run.status).toBe("paused");
    expect(paused.progress.completed).toBe(1);
    lateEvent?.();
    expect(
      (await app.execute("runs.get", { runId: run.run.id })).events,
    ).toEqual(paused.events);
    await app.execute("runs.control", { runId: run.run.id, action: "resume" });
    await app.waitForIdle();
    expect(
      (await app.execute("runs.get", { runId: run.run.id })).progress.completed,
    ).toBe(2);
    expect(count).toBe(2);
  });
  it("keeps cleanup failure fatal even when Halt already interrupted the provider", async () => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { app, bank } = await setup(
      runtime(async ({ signal }) => {
        started();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw Object.assign(new Error("Process cleanup failed."), {
          code: "cleanup_failed",
        });
      }),
    );
    const run = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await entered;
    await app.execute("runs.control", { runId: run.run.id, action: "halt" });
    await app.waitForIdle();
    const view = await app.execute("runs.get", { runId: run.run.id });
    expect(view.run.status).toBe("failed");
    expect(view.run.error).toContain("cleanup failed");
    expect(view.allowedActions).not.toContain("resume");
  });
  it("freezes launches, excludes gold from targets and exports, and honors idempotency", async () => {
    const inputs: unknown[] = [];
    const { app, bank } = await setup(
      runtime(async (input) => {
        inputs.push(input.question);
        return { answer: 42, text: "42" };
      }),
    );
    const input = {
      bankRevisionId: bank.id,
      agent,
      repetitions: 2,
      idempotencyKey: "stable",
    };
    const first = (await app.execute("runs.launch", input)) as RunView;
    const duplicate = (await app.execute("runs.launch", input)) as RunView;
    expect(duplicate.run.id).toBe(first.run.id);
    await app.waitForIdle();
    const view = (await app.execute("runs.get", {
      runId: first.run.id,
    })) as RunView;
    expect(view.run.status).toBe("completed");
    expect(view.results).toHaveLength(2);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).not.toHaveProperty("expected");
    expect(
      view.scoreSets[0]?.assessments.every(
        (a) => a.deterministic.status === "correct",
      ),
    ).toBe(true);
    const exported = await app.execute("runs.export-agent", {
      runId: first.run.id,
    });
    expect(JSON.stringify(exported)).not.toContain("expected");
    await expect(
      app.execute("runs.launch", { ...input, repetitions: 3 }),
    ).rejects.toThrow(/idempotency/i);
  });
  it("freezes Claude Code environment settings in the manifest, export, and idempotency identity", async () => {
    const { app, bank } = await setup();
    const claude: AgentConfig = {
      ...agent,
      harness: "claude",
      model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      settings: { maxTurns: 8, environment: { ENABLE_TOOL_SEARCH: "false" } },
    };
    const input = {
      bankRevisionId: bank.id,
      agent: claude,
      idempotencyKey: "claude-environment",
    };
    const run = (await app.execute("runs.launch", input)) as RunView;
    expect(run.run.manifest.target).toMatchObject({
      kind: "managed",
      agent: { settings: { environment: { ENABLE_TOOL_SEARCH: "false" } } },
    });
    await app.waitForIdle();
    const exported = (await app.execute("runs.export-agent", {
      runId: run.run.id,
    })) as { agent: AgentConfig };
    expect(exported.agent.settings).toEqual(claude.settings);
    await expect(
      app.execute("runs.launch", {
        ...input,
        agent: {
          ...claude,
          settings: {
            maxTurns: 8,
            environment: { ENABLE_TOOL_SEARCH: "auto" },
          },
        },
      }),
    ).rejects.toThrow(/idempotency/i);
  });
  it("rescores immutable saved evidence after preview and evaluator publication", async () => {
    const { app, bank } = await setup(
      runtime(async () => ({ answer: 42.05, text: "42.05" })),
    );
    const run = (await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    })) as RunView;
    await app.waitForIdle();
    const before = (await app.execute("runs.get", {
      runId: run.run.id,
    })) as RunView;
    expect(before.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
      "incorrect",
    );
    const draft = (await app.execute("evaluators.draft", {
      bankId: bank.bankId,
      name: "Tolerance",
      settings: { mode: "numeric", absoluteTolerance: 0.1 },
    })) as EvaluatorDraft;
    await app.execute("evaluators.preview", {
      draftId: draft.id,
      runIds: [run.run.id],
    });
    const revision = (await app.execute("evaluators.publish", {
      draftId: draft.id,
    })) as EvaluatorRevision;
    await app.execute("runs.rescore", {
      runId: run.run.id,
      evaluatorRevisionId: revision.id,
    });
    const after = (await app.execute("runs.get", {
      runId: run.run.id,
    })) as RunView;
    expect(after.scoreSets).toHaveLength(2);
    expect(after.scoreSets[1]?.assessments[0]?.deterministic.status).toBe(
      "correct",
    );
    expect(after.attempts).toEqual(before.attempts);
    expect(after.run.manifest).toEqual(before.run.manifest);
  });
  it("halts active work and resumes unfinished questions with new attempts", async () => {
    let calls = 0;
    const { app, bank } = await setup(
      runtime(async ({ signal }) => {
        calls++;
        if (calls === 1 && !signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        if (signal.aborted) throw new Error("Interrupted");
        return { answer: 42, text: "42" };
      }),
    );
    const run = (await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    })) as RunView;
    await vi.waitFor(() => expect(calls).toBe(1));
    await app.execute("runs.control", { runId: run.run.id, action: "halt" });
    await app.waitForIdle();
    expect(
      ((await app.execute("runs.get", { runId: run.run.id })) as RunView).run
        .status,
    ).toBe("halted");
    await app.execute("runs.control", { runId: run.run.id, action: "resume" });
    await app.waitForIdle();
    const view = (await app.execute("runs.get", {
      runId: run.run.id,
    })) as RunView;
    expect(view.run.status).toBe("completed");
    expect(view.attempts.map((a) => a.status)).toEqual([
      "interrupted",
      "completed",
    ]);
  });
  it("uses one researcher conversation and audits explicit gold retrieval", async () => {
    const port = runtime();
    let turns = 0;
    const messages: string[] = [];
    port.researcher = async (input) => {
      turns++;
      messages.push(input.message);
      if (turns === 1) {
        expect(input.conversationId).toBeUndefined();
        input.onEvent({
          type: "conversation.created",
          message: "Conversation ready.",
          data: { conversationId: "provider-conversation" },
        });
        const parsed = JSON.parse(input.message) as {
          baselineRun: { runId: string };
          startingAgent: AgentConfig;
        };
        const evidence = await input.readEvidence({
          runId: parsed.baselineRun.runId,
          includeGold: true,
        });
        expect(JSON.stringify(evidence)).toContain("expected");
        return {
          conversationId: "provider-conversation",
          message: "Try a focused prompt.",
          decision: "keep",
          proposal: {
            ...parsed.startingAgent,
            systemPrompt: "Answer accurately.",
          },
        };
      }
      expect(input.conversationId).toBe("provider-conversation");
      return {
        conversationId: "provider-conversation",
        message: "Done.",
        decision: "stop",
      };
    };
    const { app, bank } = await setup(port);
    const created = await app.execute("research.launch", {
      baseline: { bankRevisionId: bank.id, agent },
      researcher: agent,
      objective: "Improve accuracy.",
      maxCandidates: 1,
    });
    await app.waitForIdle();
    const view = await app.execute("research.get", {
      sessionId: created.session.id,
    });
    expect(view.session.status).toBe("completed");
    expect(view.session.runIds).toHaveLength(2);
    expect(view.session.turns).toHaveLength(2);
    expect(
      view.events.some((event) => event.type === "research.gold.retrieved"),
    ).toBe(true);
    expect(messages[0]).not.toContain("What is the answer?");
    expect(messages[0]).not.toContain("expected");
  });
  it("rejects baseline budgets before invoking a target and rejects replaced conversations", async () => {
    let targetCalls = 0;
    const port = runtime(async () => {
      targetCalls++;
      return { answer: 42, text: "42" };
    });
    port.researcher = async (input) => {
      input.onEvent({
        type: "conversation.created",
        message: "Ready.",
        data: { conversationId: "first" },
      });
      return {
        conversationId: "different",
        message: "Done.",
        decision: "stop",
      };
    };
    const { app, bank } = await setup(port);
    const input = {
      baseline: { bankRevisionId: bank.id, agent, repetitions: 2 },
      researcher: agent,
      objective: "Improve accuracy.",
      maxTargetInvocations: 1,
    };
    await expect(app.execute("research.launch", input)).rejects.toThrow(
      /budget/,
    );
    expect(targetCalls).toBe(0);
    const launched = await app.execute<"research.launch">("research.launch", {
      ...input,
      maxTargetInvocations: 5,
    });
    await app.waitForIdle();
    const view = await app.execute("research.get", {
      sessionId: launched.session.id,
    });
    expect(view.session.status).toBe("failed");
    expect(view.session.conversationId).toBe("first");
    expect(view.session.error).toContain("conversation ID");
  });
});

it("retains safe transient attempts and does not retry a wrong answer", async () => {
  let calls = 0;
  const { app, bank } = await setup(
    runtime(async () => {
      calls++;
      if (calls === 1)
        throw Object.assign(new Error("Provider busy"), {
          code: "target_failure",
          executionFailure: {
            category: "rate-limit",
            transient: true,
            retrySafety: "not-started",
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          },
        });
      return { answer: 41, text: "41" };
    }),
  );
  const run = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.run.id });
  expect(calls).toBe(2);
  expect(view.attempts.map((a) => a.status)).toEqual(["failed", "completed"]);
  expect(view.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
    "incorrect",
  );
});
it("creates an acknowledged linked retry of failed slots without changing the original", async () => {
  let fail = true;
  const { app, bank } = await setup(
    runtime(async () => {
      if (fail)
        throw Object.assign(new Error("Unknown failure"), {
          code: "target_failure",
        });
      return { answer: 42, text: "42" };
    }),
  );
  const original = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  await expect(
    app.execute("runs.retry-failed", {
      runId: original.run.id,
      idempotencyKey: "retry",
    }),
  ).rejects.toThrow(/duplicate/i);
  fail = false;
  const retry = await app.execute("runs.retry-failed", {
    runId: original.run.id,
    idempotencyKey: "retry",
    acknowledgeDuplicateWork: true,
  });
  await app.waitForIdle();
  expect(retry.run.manifest).toEqual(original.run.manifest);
  expect(retry.run.retryOf?.runId).toBe(original.run.id);
  expect(
    (await app.execute("runs.get", { runId: original.run.id })).attempts,
  ).toHaveLength(1);
  expect(
    (await app.execute("runs.get", { runId: retry.run.id })).results[0]?.status,
  ).toBe("completed");
});

it("caps transient retries at three physical attempts", async () => {
  let calls = 0;
  const { app, bank } = await setup(
    runtime(async () => {
      calls++;
      throw Object.assign(new Error("Busy"), {
        code: "target_failure",
        executionFailure: {
          category: "provider-capacity",
          transient: true,
          retrySafety: "not-started",
        },
      });
    }),
  );
  const run = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  expect(calls).toBe(3);
  expect(
    (await app.execute("runs.get", { runId: run.run.id })).results[0]?.status,
  ).toBe("failed");
});
it("does not retry after observed tool activity even if a runtime claims safety", async () => {
  let calls = 0;
  const { app, bank } = await setup(
    runtime(async (input) => {
      calls++;
      input.onEvent({ type: "tool.started", message: "Tool admitted" });
      throw Object.assign(new Error("Busy"), {
        code: "target_failure",
        executionFailure: {
          category: "rate-limit",
          transient: true,
          retrySafety: "not-started",
        },
      });
    }),
  );
  const run = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  expect(calls).toBe(1);
  expect(
    (await app.execute("runs.get", { runId: run.run.id })).attempts[0]?.failure
      ?.classification?.retrySafety,
  ).toBe("unsafe");
});
it("cancels retry waiting without another invocation", async () => {
  let calls = 0;
  const { app, bank } = await setup(
    runtime(async () => {
      calls++;
      throw Object.assign(new Error("Busy"), {
        code: "target_failure",
        executionFailure: {
          category: "rate-limit",
          transient: true,
          retrySafety: "not-started",
          retryAfterMs: 30000,
        },
      });
    }),
  );
  const run = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await vi.waitFor(async () => {
    const view = await app.execute("runs.get", { runId: run.run.id });
    expect(
      view.events.some((event) => event.type === "question.retry.waiting"),
    ).toBe(true);
  });
  await app.execute("runs.control", { runId: run.run.id, action: "cancel" });
  await app.waitForIdle();
  expect(calls).toBe(1);
  expect(
    (await app.execute("runs.get", { runId: run.run.id })).run.status,
  ).toBe("cancelled");
});

it.each(["uninterrupted", "resumed"])(
  "applies reduced shared admission to concurrent automatic retries (%s)",
  async (mode) => {
    let calls = 0,
      active = 0,
      peak = 0;
    let release!: () => void;
    const firstPair = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, bank } = await setup(
      runtime(async () => {
        const number = ++calls;
        if (number <= 2) {
          if (number === 2) release();
          await firstPair;
          throw Object.assign(new Error("Busy"), {
            code: "target_failure",
            executionFailure: {
              category: "rate-limit",
              transient: true,
              retrySafety: "not-started",
              retryAfterMs: 1000,
            },
          });
        }
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 80));
        active--;
        return { answer: 42, text: "42" };
      }),
    );
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      repetitions: 2,
      limits: { concurrency: 2 },
    });
    if (mode === "resumed") {
      const runId = run.id;
      await vi.waitFor(async () => {
        const view = await app.execute("runs.get", { runId });
        expect(
          view.events.filter((e) => e.type === "question.retry.waiting"),
        ).toHaveLength(2);
      });
      await app.execute("runs.control", { runId, action: "pause" });
      await app.waitForIdle();
      expect(calls).toBe(2);
      await app.execute("runs.control", { runId, action: "resume" });
    }
    await app.waitForIdle();
    expect(calls).toBe(4);
    expect(peak).toBe(1);
  },
);

describe("evaluator revision lifecycle", () => {
  const example = {
    id: "label",
    questionId: "q1",
    answer: 42,
    expectedStatus: "correct" as const,
  };
  it("gates the initial evaluator and records its formatted calibration basis", async () => {
    const { app } = await setup();
    const input = {
      name: "Strict",
      questions: [
        {
          id: "q1",
          text: "Answer?",
          expected: "42",
          answerFormat: {
            type: "scalar" as const,
            valueType: "string" as const,
          },
        },
      ],
    };
    const settings = {
      representationPolicy: "strict" as const,
      calibrationExamples: [example],
    };
    await expect(
      app.execute("banks.create", { ...input, evaluator: settings }),
    ).rejects.toMatchObject({ code: "calibration_failed" });
    expect((await app.execute("workspace.get", {})).banks).toHaveLength(1);
    const bank = await app.execute<"banks.create">("banks.create", {
      ...input,
      evaluator: {
        ...settings,
        calibrationExamples: [{ ...example, expectedStatus: "incorrect" }],
      },
    });
    const detail = await app.execute("banks.get", { bankId: bank.bankId });
    expect(detail.evaluatorRevisions[0]?.calibration).toMatchObject({
      bankRevisionId: bank.id,
      passed: 1,
    });
  });
  it("enforces derived table formats in calibration and external preview", async () => {
    const port = runtime(async () => ({
      text: "rows",
      answer: ["A"],
      evidenceScope: "answer-only",
    }));
    const { app } = await setup(port);
    const expected = {
      type: "table",
      columns: [{ name: "name", type: "string" }],
      rows: [{ name: "A" }],
    };
    const bank = await app.execute("banks.create", {
      name: "Names",
      questions: [{ id: "q1", text: "Names?", expected }],
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target: {
        kind: "external",
        adapterId: "http",
        adapterVersion: 1,
        name: "Fixture",
        configuration: {},
      },
    });
    await app.waitForIdle();
    const draft = await app.execute("evaluators.draft", {
      name: "Strict",
      bankId: bank.bankId,
      settings: {
        representationPolicy: "strict",
        columnAliases: { name: ["alias"] },
        calibrationExamples: [
          { ...example, answer: ["A"] },
          { ...example, id: "alias", answer: [{ alias: "A" }] },
          { ...example, id: "rows", answer: expected.rows },
        ],
      },
    });
    const preview = await app.execute("evaluators.preview", {
      draftId: draft.id,
      runIds: [run.id],
    });
    expect(preview.calibration?.results.map((r) => r.actual.status)).toEqual([
      "incorrect",
      "incorrect",
      "correct",
    ]);
    expect(preview.runs[0]?.rows[0]?.after).toEqual(
      preview.calibration?.results[0]?.actual,
    );
    await expect(
      app.execute("evaluators.publish", { draftId: draft.id }),
    ).rejects.toMatchObject({ code: "calibration_failed" });
  });
  it.each(["managed", "external"] as const)(
    "calibrates the same selected answer as %s preview",
    async (kind) => {
      const rows = [{ score: 42 }];
      const managed = kind === "managed";
      const answer = managed ? rows : { data: rows };
      const { app } = await setup(
        runtime(async () => ({ answer, text: "Done" })),
      );
      const settings = {
        mode: "custom" as const,
        evidenceRequirement: "answer" as const,
        representationPolicy: "strict" as const,
        answerPath: managed ? "/0/score" : "/data",
        code: managed
          ? "return {verdict: input.answer === 42};"
          : "return {verdict: input.answer[0].score === 42};",
      };
      const bank = await app.execute<"banks.create">("banks.create", {
        name: "Cells",
        questions: [
          {
            id: "q1",
            text: "Score?",
            expected: {
              type: "table",
              columns: [{ name: "score", type: "integer" }],
              rows,
            },
          },
        ],
        evaluator: settings,
      });
      const target = managed
        ? { kind: "managed" as const, agent }
        : {
            kind: "external" as const,
            name: "Fixture",
            adapterId: "http",
            adapterVersion: 1,
            configuration: {},
          };
      const { run } = await app.execute<"runs.launch">("runs.launch", {
        bankRevisionId: bank.id,
        target,
      });
      await app.waitForIdle();
      const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
        bankId: bank.bankId,
        name: "Selected score",
        settings: {
          ...settings,
          calibrationExamples: [
            { ...example, answer },
            {
              ...example,
              id: "extra",
              answer: managed
                ? [{ score: 42, extra: 1 }]
                : { data: [{ score: 42, extra: 1 }] },
              expectedStatus: "incorrect",
            },
          ],
        },
      });
      const preview = await app.execute("evaluators.preview", {
        draftId: draft.id,
        runIds: [run.id],
      });
      const row = preview.runs[0]?.rows[0];
      expect(row?.before?.status).toBe("correct");
      expect(row?.after.status).toBe("correct");
      expect(preview.calibration?.results[0]?.actual).toEqual(row?.after);
      expect(preview.calibration?.passed).toBe(2);
    },
  );
  it("requires table formats independently of reference row count", async () => {
    const { app, bank } = await setup();
    const answerFormat = { type: "list" as const, itemType: "json" as const };
    for (const rows of [[], [{ name: "A" }]]) {
      const expected = {
        type: "table",
        columns: [{ name: "name", type: "string" }],
        rows,
      };
      await expect(
        app.execute("banks.revise", {
          bankId: bank.bankId,
          name: "Tables",
          questions: [{ id: "q1", text: "Names?", expected, answerFormat }],
        }),
      ).rejects.toThrow(/reference columns/i);
    }
    await expect(
      app.execute("banks.create", {
        name: "Empty",
        questions: [
          {
            id: "q1",
            text: "Names?",
            expected: { type: "empty_table" },
            answerFormat,
          },
        ],
      }),
    ).resolves.toHaveProperty("id");
  });
  it("checks activation and launch against the requested references and selection", async () => {
    const port = runtime();
    const resolve = vi.spyOn(port, "resolveTarget");
    const { app, bank } = await setup(port);
    const bankId = bank.bankId;
    const draft = await app.execute("evaluators.draft", {
      name: "Amounts",
      bankId,
      settings: { questionOverrides: { q1: { mode: "numeric" } } },
    });
    const evaluator = await app.execute("evaluators.publish", {
      draftId: draft.id,
      activate: false,
    });
    const changed = await app.execute("banks.revise", {
      bankId,
      name: "Revised",
      questions: [
        { id: "q1", text: "Amount?", expected: "forty-two" },
        { id: "q2", text: "Value?", expected: 42 },
      ],
    });
    const evaluatorRevisionId = evaluator.id;
    await expect(
      app.execute("evaluators.activate", { bankId, evaluatorRevisionId }),
    ).rejects.toThrow(/numeric/i);
    const launch = { agent, evaluatorRevisionId, bankRevisionId: changed.id };
    await expect(app.execute("runs.launch", launch)).rejects.toThrow(
      /numeric/i,
    );
    expect(resolve).not.toHaveBeenCalled();
    await app.execute("runs.launch", { ...launch, questionIds: ["q2"] });
    await app.execute("runs.launch", { ...launch, bankRevisionId: bank.id });
    await app.waitForIdle();
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it("previews one snapshot and rejects conflicting edits and follow-up commands", async () => {
    const { app, bank } = await setup();
    const { run } = await app.execute("runs.launch", {
      agent,
      bankRevisionId: bank.id,
    });
    await app.waitForIdle();
    const input = {
      bankId: bank.bankId,
      name: "Calibration",
      settings: { calibrationExamples: [example] },
    };
    const first = await app.execute<"evaluators.draft">(
      "evaluators.draft",
      input,
    );
    const draftId = first.id;
    const pending = app.execute("evaluators.preview", {
      draftId,
      runIds: [run.id],
    });
    const second = await app.execute("evaluators.draft", {
      ...input,
      draftId,
      expectedVersion: first.version,
      settings: {
        calibrationExamples: [{ ...example, id: "changed", answer: 43 }],
      },
    });
    expect((await pending).calibration?.results[0]?.id).toBe("label");
    const stale = { draftId, expectedVersion: first.version };
    await expect(
      app.execute("evaluators.draft", { ...input, ...stale }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      app.execute("evaluators.publish", stale),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      app.execute("evaluators.calibrate", stale),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      app.execute("evaluators.preview", { ...stale, runIds: [run.id] }),
    ).rejects.toMatchObject({ code: "conflict" });
    const detail = await app.execute("banks.get", { bankId: bank.bankId });
    expect(detail.evaluatorDrafts).toEqual([second]);
    expect(detail.evaluatorRevisions).toHaveLength(1);
    const ready = await app.execute<"evaluators.draft">("evaluators.draft", {
      ...input,
      draftId,
      expectedVersion: second.version,
    });
    const publication = await app.execute("evaluators.publish", {
      draftId,
      expectedVersion: ready.version,
    });
    const published = await app.execute("banks.get", { bankId: bank.bankId });
    expect(published.evaluatorDrafts[0]?.publishedRevisionId).toBe(
      publication.id,
    );
    await expect(
      app.execute("evaluators.publish", {
        draftId,
        expectedVersion: ready.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

it("retains a safe capacity retry when Pause drains an active attempt", async () => {
  let calls = 0;
  let release!: () => void;
  const drain = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { app, bank } = await setup(
    runtime(async () => {
      if (++calls === 1) {
        await drain;
        throw Object.assign(new Error("Busy"), {
          code: "target_failure",
          executionFailure: {
            category: "provider-capacity",
            transient: true,
            retrySafety: "not-started",
          },
        });
      }
      return { answer: 42, text: "42" };
    }),
  );
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  const runId = run.id;
  try {
    await vi.waitFor(() => expect(calls).toBe(1));
    await app.execute("runs.control", { runId, action: "pause" });
  } finally {
    release();
  }
  await app.waitForIdle();
  const paused = await app.execute("runs.get", { runId });
  expect(paused.results[0]?.status).toBe("interrupted");
  expect(paused.attempts[0]?.status).toBe("failed");
  expect(paused.events.some((e) => e.type === "question.retry.waiting")).toBe(
    true,
  );
  expect(calls).toBe(1);
  await app.execute("runs.control", { runId, action: "resume" });
  await app.waitForIdle();
  expect((await app.execute("runs.get", { runId })).progress.completed).toBe(1);
  expect(calls).toBe(2);
});

it("rejects references too deep for a frozen bank before publication and explains legacy launch failures", async () => {
  const { app, bank, directory } = await setup();
  const nested = (depth: number) =>
    JSON.parse(
      "[".repeat(depth) + "42" + "]".repeat(depth),
    ) as BankRevision["questions"][number]["expected"];
  const questions = [
    ...bank.questions,
    { id: "deep", text: "Nested?", tags: [], expected: nested(996) },
  ];
  const legacy = {
    ...bank,
    id: "legacy-deep",
    number: 2,
    questions,
    digest: digest(questions),
  };
  const db = new Database(join(directory, "workspace.sqlite"));
  try {
    db.insert("bankRevision", legacy);
  } finally {
    db.close();
  }
  const launch = (bankRevisionId: string) =>
    app.execute("runs.launch", { agent, bankRevisionId, questionIds: ["q1"] });
  const error = {
    code: "invalid_input",
    message: expect.stringMatching(/deep.*995/),
  };
  await expect(launch(legacy.id)).rejects.toMatchObject(error);
  await expect(
    app.execute("banks.create", { name: "Invalid", questions }),
  ).rejects.toMatchObject(error);
  await expect(
    app.execute("banks.revise", {
      bankId: bank.bankId,
      name: "Invalid",
      questions,
    }),
  ).rejects.toMatchObject(error);
  expect((await app.execute("runs.list", {})).total).toBe(0);
  const valid = await app.execute("banks.create", {
    name: "Boundary",
    questions: [...bank.questions, { ...questions[1]!, expected: nested(995) }],
  });
  const { run } = await launch(valid.id);
  await app.waitForIdle();
  expect(
    (await app.execute("runs.get", { runId: run.id })).progress.completed,
  ).toBe(1);
});
