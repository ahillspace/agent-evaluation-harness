import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { BankRevision, RuntimePort } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication, type Application } from "./application.js";

let app: Application,
  runtime: RuntimePort,
  bank: BankRevision,
  directory: string;
const judge = { enabled: true, agent };
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "aeh-pass-checkpoints-"));
  runtime = fixtureRuntime();
  app = await createApplication({ runtime, dataDirectory: directory });
  bank = await app.execute("banks.create", {
    name: "Two answers",
    questions: [
      { id: "a", text: "One?", expected: 42 },
      { id: "b", text: "Two?", expected: 42 },
    ],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await rm(directory, { recursive: true, force: true });
});
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((done) => {
    release = done;
  });
  return { release, wait };
}
async function launch() {
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  return run.id;
}
it.each([true, false])(
  "selects a saved score despite a rejected request (reject first %s)",
  async (rejectFirst) => {
    const runId = await launch();
    const entered = gate(),
      finish = gate(),
      resolving = gate(),
      reject = gate();
    runtime.judge = async () => {
      entered.release();
      await finish.wait;
      return { verdict: true };
    };
    const score = app.execute<"runs.assess">("runs.assess", {
      runId,
      name: "Valid",
      source: "llm",
      judge,
    });
    await entered.wait;
    runtime.resolveAgent = async () => {
      resolving.release();
      await reject.wait;
      throw new Error("Unavailable judge");
    };
    const rejected = expect(
      app.execute<"runs.assess">("runs.assess", {
        runId,
        name: "Rejected",
        source: "llm",
        judge,
      }),
    ).rejects.toThrow(/Unavailable judge/);
    await resolving.wait;
    if (rejectFirst) {
      reject.release();
      await rejected;
    }
    finish.release();
    const saved = await score;
    if (!rejectFirst) {
      reject.release();
      await rejected;
    }
    const view = await app.execute("runs.get", { runId });
    expect(view.selectedAssessmentPassId).toBe(saved.id);
    expect(view.assessmentPasses).toHaveLength(2);
  },
);
it("keeps a later score choice through judge resolution, assessment and retry", async () => {
  const runId = await launch();
  const original = (await app.execute("runs.get", { runId }))
    .selectedAssessmentPassId!;
  const entered = gate(),
    finish = gate();
  runtime.resolveAgent = async (value) => {
    entered.release();
    await finish.wait;
    return value;
  };
  runtime.judge = async () => {
    throw new Error("Temporary failure");
  };
  const scoring = app.execute<"runs.assess">("runs.assess", {
    runId,
    name: "Earlier",
    source: "llm",
    judge,
  });
  await entered.wait;
  const newer = await app.execute<"runs.assess">("runs.assess", {
    runId,
    name: "Later",
    source: "deterministic",
  });
  finish.release();
  const earlier = await scoring;
  expect(
    (await app.execute("runs.get", { runId })).selectedAssessmentPassId,
  ).toBe(newer.id);

  const retryEntered = gate(),
    retryFinish = gate();
  runtime.judge = async () => {
    retryEntered.release();
    await retryFinish.wait;
    return { verdict: true };
  };
  const retry = app.execute("runs.retry-assessment", {
    runId,
    passId: earlier.id,
  });
  await retryEntered.wait;
  await app.execute("runs.select-assessment", { runId, passId: original });
  retryFinish.release();
  const saved = await retry;
  await app.close();
  app = await createApplication({ runtime, dataDirectory: directory });
  expect(
    (await app.execute("runs.get", { runId })).selectedAssessmentPassId,
  ).toBe(original);
  expect(
    (await app.execute("runs.assessment", { runId, passId: saved.id })).coverage
      .correct,
  ).toBe(2);
});
it("rejects an explicitly disabled LLM assessment before resolving its agent", async () => {
  const runId = await launch();
  const resolve = vi.spyOn(runtime, "resolveAgent");
  runtime.judge = vi.fn(async () => ({ verdict: true }));
  const input = { runId, name: "LLM", source: "llm" as const };
  await expect(
    app.execute<"runs.assess">("runs.assess", {
      ...input,
      judge: { agent, enabled: false },
    }),
  ).rejects.toThrow(/disabled|enable/i);
  expect(resolve).not.toHaveBeenCalled();
  expect(runtime.judge).not.toHaveBeenCalled();
  const saved = await app.execute<"runs.assess">("runs.assess", {
    ...input,
    judge: { agent },
  });
  expect(saved.coverage.correct).toBe(2);
});
it("keeps in-flight LLM evidence visible on a finding without permitting duplicate retries", async () => {
  const entered = gate(),
    finish = gate();
  runtime.judge = vi
    .fn()
    .mockImplementationOnce(async () => {
      entered.release();
      await finish.wait;
      throw new Error("temporary");
    })
    .mockResolvedValue({ verdict: true });
  const {
    run: { id: runId },
  } = await app.execute<"runs.launch">("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge,
    limits: { concurrency: 1 },
  });
  await entered.wait;
  const passId = "original_llm_" + runId;
  try {
    const finding = await app.execute("banks.report-finding", {
      runId,
      passId,
      bankId: bank.bankId,
      bankRevisionId: bank.id,
      questionId: "a",
      kind: "reference",
      title: "Check",
    });
    const ref = { runId, passId: finding.passId! };
    const frozen = await app.execute("runs.export-assessment", ref);
    expect(frozen.judgments[0]?.request).toMatchObject({
      question: { id: "a" },
    });
    expect(frozen.retryableJudgments).toBe(0);
    await expect(
      app.execute("runs.retry-assessment", ref),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(runtime.judge).toHaveBeenCalledTimes(1);
  } finally {
    finish.release();
  }
  await app.waitForIdle();
  expect(
    (await app.execute("runs.retry-assessment", { runId, passId })).coverage
      .correct,
  ).toBe(2);
  expect(runtime.judge).toHaveBeenCalledTimes(3);
});
it("records shutdown consistently for started and unstarted judgments", async () => {
  const runId = await launch(),
    entered = gate(),
    finish = gate();
  runtime.judge = async ({ signal }) => {
    entered.release();
    await finish.wait;
    signal.throwIfAborted();
    return { verdict: true };
  };
  const scoring = app.execute<"runs.assess">("runs.assess", {
    runId,
    name: "Stopped",
    source: "llm",
    judge,
  });
  await entered.wait;
  const closed = app.close();
  finish.release();
  const saved = await scoring;
  await closed;
  app = await createApplication({ runtime, dataDirectory: directory });
  const view = await app.execute("runs.get", { runId });
  expect(
    view.events
      .filter((e) => e.type.startsWith("assessment."))
      .map((e) => e.type),
  ).toEqual(["assessment.interrupted"]);
  const ref = { runId, passId: saved.id };
  const reopened = await app.execute("runs.export-assessment", ref);
  expect(reopened.retryableJudgments).toBe(2);
  expect(reopened.judgments[1]?.explanation).toMatch(/interrupted/i);
  const retry = await app.execute<"runs.retry-assessment">(
    "runs.retry-assessment",
    ref,
  );
  expect(retry.coverage.correct).toBe(2);
});
it("links a paused original retry to its immutable before-state", async () => {
  const entered = gate(),
    finish = gate();
  runtime.judge = vi
    .fn()
    .mockImplementationOnce(async () => {
      entered.release();
      await finish.wait;
      throw Error("temporary");
    })
    .mockResolvedValue({ verdict: true });
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge,
    limits: { concurrency: 1 },
  });
  const runId = run.id;
  await entered.wait;
  try {
    await app.execute("runs.control", { runId, action: "pause" });
  } finally {
    finish.release();
  }
  await app.waitForIdle();
  const original = (
    await app.execute("runs.get", { runId })
  ).assessmentPasses!.find((p) => p.source === "llm")!;
  const child = await app.execute("runs.retry-assessment", {
    runId,
    passId: original.id,
  });
  await app.execute("runs.control", { runId, action: "resume" });
  await app.waitForIdle();
  const before = await app.execute("runs.assessment", {
    runId,
    passId: child.parentPassId!,
  });
  expect(before.coverage).toMatchObject({ answered: 1, errors: 1, judged: 0 });
  expect(child.coverage).toMatchObject({ answered: 1, errors: 0, judged: 1 });
  expect(
    (await app.execute("runs.assessment", { runId, passId: original.id }))
      .coverage.answered,
  ).toBe(2);
});
it("requires a new evaluator for missing activity instead of repeatedly retrying", async () => {
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "answer-only",
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target: {
      kind: "external",
      adapterId: "http",
      adapterVersion: 1,
      name: "Endpoint",
      configuration: {},
    },
  });
  await app.waitForIdle();
  const draft = await app.execute("evaluators.draft", {
    name: "Trace required",
    bankId: bank.bankId,
    settings: { evidenceRequirement: "internal-activity" },
  });
  const revision = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const runId = run.id;
  const pass = await app.execute("runs.assess", {
    runId,
    source: "deterministic",
    name: "Check",
    evaluatorRevisionId: revision.id,
  });
  expect(pass.retryableJudgments).toBe(0);
  expect(pass.retryUnavailableReason).toMatch(/compatible/i);
  await expect(
    app.execute("runs.retry-assessment", { runId, passId: pass.id }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId: revision.id,
  });
  const view = await app.execute("runs.get", { runId });
  const rescored = view.assessmentPasses!.filter(
    (item) => item.basis.evaluatorRevisionId === revision.id,
  );
  expect(rescored.map((item) => item.retryableJudgments)).toEqual([0, 0]);
});
it("projects retry eligibility from frozen evidence on a v5 pass without rewriting it", async () => {
  runtime.execute = async () => ({
    answer: 42,
    text: "42",
    evidenceScope: "answer-only",
  });
  const runId = await launch();
  const draft = await app.execute("evaluators.draft", {
    bankId: bank.bankId,
    name: "Trace for the second question",
    settings: {
      questionOverrides: { b: { evidenceRequirement: "internal-activity" } },
    },
  });
  const revision = await app.execute("evaluators.publish", {
    draftId: draft.id,
  });
  const pass = await app.execute("runs.assess", {
    runId,
    name: "Before upgrade",
    source: "deterministic",
    evaluatorRevisionId: revision.id,
  });
  expect(pass.coverage).toMatchObject({ judged: 1, unjudged: 1 });
  await app.close();
  const path = join(directory, "workspace.sqlite");
  const passId = "legacy";
  const bytes = JSON.stringify({
    ...pass,
    id: passId,
    retryableJudgments: 1,
    retryUnavailableReason: undefined,
    judgments: pass.judgments.map(
      ({ reason: _reason, ...judgment }) => judgment,
    ),
  });
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec("PRAGMA user_version=5");
    legacy
      .prepare(
        "INSERT INTO records(kind,id,value) VALUES('assessmentPass',?,?)",
      )
      .run(passId, bytes);
  } finally {
    legacy.close();
  }
  app = await createApplication({ runtime, dataDirectory: directory });
  const saved = await app.execute("runs.assessment", { runId, passId });
  const live = await app.execute("runs.observe", { runId });
  const results = await app.execute("runs.list", {});
  for (const item of [
    saved,
    live.assessmentPasses?.find((p) => p.id === passId),
    results.runs[0]?.assessmentPasses?.find((p) => p.id === passId),
  ]) {
    expect(item?.retryableJudgments).toBe(0);
    expect(item?.retryUnavailableReason).toMatch(/compatible/i);
  }
  await expect(
    app.execute("runs.retry-assessment", { runId, passId }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  const db = new DatabaseSync(path);
  try {
    expect(
      db
        .prepare(
          "SELECT value FROM records WHERE kind='assessmentPass' AND id=?",
        )
        .get(passId)?.value,
    ).toBe(bytes);
  } finally {
    db.close();
  }
});
it("checkpoints individual requests and judgments, projects live coverage and seals once", async () => {
  const runId = await launch();
  const entered = gate(),
    finish = gate();
  runtime.judge = async (input) => {
    if (input.question.id === "b") {
      entered.release();
      await finish.wait;
    }
    return { verdict: true, custom: "x".repeat(25000) };
  };
  const writes = vi.spyOn(Database.prototype, "update");
  const pending = app.execute<"runs.assess">("runs.assess", {
    runId,
    source: "llm",
    name: "Live",
    judge,
  });
  await entered.wait;
  try {
    const live = await app.execute("runs.observe", { runId });
    const pass = live.assessmentPasses!.find((p) => p.name === "Live")!;
    expect(pass.coverage).toMatchObject({ judged: 1, unjudged: 1 });
    expect(pass.judgments[0]).not.toHaveProperty("response");
    expect(live.performance?.judge.reporting?.inputTokens.pending).toBe(1);
    const detail = await app.execute("runs.export-assessment", {
      runId,
      passId: pass.id,
    });
    expect(detail.judgments[0]?.response).toMatchObject({ verdict: true });
    expect(detail.judgments[1]?.request).toBeDefined();
    await expect(
      app.execute("banks.report-finding", {
        runId,
        bankId: bank.bankId,
        bankRevisionId: bank.id,
        questionId: "b",
        resultId: pass.judgments[1]!.resultId,
        passId: pass.id,
        kind: "reference",
        title: "Check",
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  } finally {
    finish.release();
  }
  const sealed = await pending;
  expect(
    writes.mock.calls.filter(([kind]) => kind === "assessmentPass"),
  ).toHaveLength(1);
  const db = new Database(join(directory, "workspace.sqlite"));
  try {
    expect(() =>
      db.checkpointJudgment(sealed.id, sealed.judgments[0]!),
    ).toThrow(/running/);
  } finally {
    db.close();
  }
});
async function prepareJev(onQuestion: (id: string) => Promise<void>) {
  const runId = await launch();
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Jev",
    settings: {},
  });
  runtime.classifier = {
    resolveConnection: async (connectionId) => ({
      connectionId,
      provider: "typesafe",
      credentialFields: ["apiKey"],
      settings: {},
    }),
    evaluate: async (input) => {
      const request = { id: input.evidence.question.id };
      input.onRequest(request);
      await onQuestion(request.id);
      input.signal.throwIfAborted();
      return {
        request,
        response: { ok: true },
        model: input.configuration.model,
        checks: {
          answer: {
            choice: "acceptable",
            confidence: 1,
            probabilities: { acceptable: 1, incorrect: 0 },
          },
          reference: {
            choice: "suspected_issue",
            confidence: 1,
            probabilities: { suspected_issue: 1 },
          },
        },
      };
    },
  };
  return {
    runId,
    source: "jev" as const,
    name: "Jev",
    jevJudge: { connectionId: "test" },
  };
}
function findings() {
  return app.execute("banks.findings", { bankId: bank.bankId });
}
it.each(["completed", "interrupted"])(
  "publishes automatic Jev findings only with the %s pass",
  async (status) => {
    const entered = gate(),
      finish = gate();
    const input = await prepareJev(async (id) => {
      if (id === "b") {
        entered.release();
        await finish.wait;
      }
    });
    const pending = app.execute<"runs.assess">("runs.assess", input);
    await entered.wait;
    const before = await findings();
    const closing = status === "interrupted" ? app.close() : undefined;
    finish.release();
    const pass = await pending;
    if (closing) {
      await closing;
      app = await createApplication({ runtime, dataDirectory: directory });
    }
    expect(before).toEqual([]);
    expect(pass.status).toBe(status);
    const flagged = await findings();
    expect(flagged).toHaveLength(closing ? 1 : 2);
    expect(flagged[0]).toMatchObject({
      runId: input.runId,
      passId: pass.id,
      questionId: "a",
      resultId: pass.judgments[0]!.resultId,
    });
    if (!closing) {
      await app.execute<"runs.assess">("runs.assess", input);
      expect(await findings()).toEqual(flagged);
    }
  },
);
it("recovers both flagged checkpoints when finding publication fails during sealing", async () => {
  const input = await prepareJev(async () => {});
  const db = new DatabaseSync(join(directory, "workspace.sqlite"));
  try {
    db.exec(`CREATE TRIGGER block_finding BEFORE INSERT ON records
      WHEN NEW.kind='bankFinding' AND json_extract(NEW.value,'$.questionId')='b'
      BEGIN SELECT RAISE(ABORT, 'publication failed'); END`);
    await expect(
      app.execute<"runs.assess">("runs.assess", input),
    ).rejects.toThrow("publication failed");
    expect(await findings()).toEqual([]);
    db.exec("DROP TRIGGER block_finding");
  } finally {
    db.close();
  }
  await app.close();
  app = await createApplication({ runtime, dataDirectory: directory });
  const flagged = await findings();
  expect(flagged.map((f) => f.questionId)).toEqual(["a", "b"]);
  const recovered = await app.execute("runs.assessment", {
    runId: input.runId,
    passId: flagged[0]!.passId!,
  });
  expect(recovered.status).toBe("interrupted");
  expect(recovered.coverage.judged).toBe(2);
});
it("reopens both pending and completed Jev checkpoints without replaying a saved success", async () => {
  const pending = await mkdtemp(join(directory, "pending-"));
  const completed = await mkdtemp(join(directory, "completed-"));
  const snapshot = (destination: string) => {
    const db = new DatabaseSync(join(directory, "workspace.sqlite"));
    try {
      db.prepare("VACUUM INTO ?").run(join(destination, "workspace.sqlite"));
    } finally {
      db.close();
    }
  };
  const append = Database.prototype.append;
  let saved = false;
  vi.spyOn(Database.prototype, "append").mockImplementation(function (
    this: Database,
    event,
  ) {
    if (event.type === "jev.completed" && !saved) {
      snapshot(completed);
      saved = true;
    }
    return append.call(this, event);
  });
  const calls: string[] = [];
  const input = await prepareJev(async (id) => {
    calls.push(id);
    if (calls.length === 1) snapshot(pending);
    if (id === "b")
      throw Object.assign(Error("Malformed body"), { response: null });
  });
  const pass = await app.execute<"runs.assess">("runs.assess", input);
  const ref = { runId: input.runId, passId: pass.id };
  const exported = await app.execute("runs.export-assessment", ref);
  expect.soft(exported.judgments[1]).toHaveProperty("response", null);
  await app.close();
  app = await createApplication({ runtime, dataDirectory: pending });
  const interrupted = await app.execute("runs.export-assessment", ref);
  expect(await findings()).toEqual([]);
  expect.soft(interrupted.judgments[0]).toMatchObject({
    status: "error",
    request: { id: "a" },
    error: { code: "interrupted" },
  });
  await app.close();
  app = await createApplication({ runtime, dataDirectory: completed });
  const recovered = await app.execute("runs.export-assessment", ref);
  expect(recovered.status).toBe("interrupted");
  const flagged = await findings();
  expect(flagged).toMatchObject([
    { ...ref, resultId: pass.judgments[0]!.resultId, questionId: "a" },
  ]);
  expect
    .soft(recovered.judgments[0])
    .toMatchObject({ status: "correct", response: { ok: true } });
  expect(calls).toEqual(["a", "b"]);
  await app.execute("runs.retry-assessment", ref);
  expect(calls).toEqual(["a", "b", "b"]);
  expect(await findings()).toEqual(flagged);
});

it("uses judge instructions for a minimal judge and preserves an independent prompt", async () => {
  const prompts: string[] = [];
  runtime.judge = async ({ configuration }) => {
    prompts.push(configuration.agent!.systemPrompt);
    return { verdict: true };
  };
  const minimal = { harness: "codex", model: "fixture" };
  const { run } = await app.execute<"runs.launch">("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent: minimal },
  });
  await app.waitForIdle();
  const score = (name: string, systemPrompt?: string) =>
    app.execute<"runs.assess">("runs.assess", {
      runId: run.id,
      source: "llm",
      name,
      judge: {
        agent: { ...minimal, systemPrompt },
        instructions: "Grade equivalence.",
      },
    });
  const saved = await score("Updated");
  await score("Independent", "Separate policy.");
  const original = run.manifest.judge.instructions;
  expect(prompts).toEqual([
    original,
    original,
    "Grade equivalence.",
    "Grade equivalence.",
    "Separate policy.",
    "Separate policy.",
  ]);
  expect(run.manifest.judge.agent?.systemPrompt).toBe(original);
  expect(saved.configuration.judge?.agent?.systemPrompt).toBe(
    "Grade equivalence.",
  );
});
