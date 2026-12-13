import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { AssessmentPass, RuntimePort } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";
import { measurePass } from "./assessment-passes.js";

const externalTarget = {
  kind: "external",
  adapterId: "http",
  adapterVersion: 1,
  name: "Fixture",
  configuration: {},
} as const;

function barrier() {
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { enter, started, release, gate };
}

async function setup(overrides: Partial<RuntimePort> = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-compare-"));
  const runtime = fixtureRuntime(overrides);
  const open = () => createApplication({ dataDirectory, runtime });
  let app = await open();
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Answers",
    questions: ["a", "b"].map((id) => ({ id, text: id + "?", expected: 42 })),
  });
  const launch = async () =>
    (await app.execute("runs.launch", { bankRevisionId: bank.id, agent })).run
      .id;
  const compare = (runIds: string[], evaluatorRevisionId?: string) =>
    app.execute("runs.compare", { runIds, evaluatorRevisionId });
  const note = (pass: AssessmentPass) =>
    app.execute("runs.review-assessment", {
      runId: pass.runId,
      parentPassId: pass.id,
      name: "Notes",
      overrides: [
        {
          resultId: pass.judgments[0]!.resultId,
          verdict: null,
          note: "Checked",
        },
      ],
    });
  async function reopen(records: AssessmentPass[] = []) {
    await app.close();
    if (records.length) {
      const db = new Database(join(dataDirectory, "workspace.sqlite"));
      try {
        for (const record of records) db.insert("assessmentPass", record);
      } finally {
        db.close();
      }
    }
    app = await open();
    return app;
  }
  return { app, bank, launch, compare, note, reopen, dataDirectory };
}

it("checks a paused review against the displayed parent when the run finishes between polls", async () => {
  const { enter, started, release, gate } = barrier();
  const { app, launch } = await setup({
    execute: async () => {
      enter();
      await gate;
      return { answer: 42, text: "42" };
    },
  });
  const runId = await launch();
  await started;
  try {
    await app.execute("runs.control", { runId, action: "pause" });
  } finally {
    release();
  }
  await app.waitForIdle();
  const { selectedAssessmentPassId: passId, results } = await app.execute(
    "runs.get",
    { runId },
  );
  const paused = await app.execute("runs.assessment", {
    runId,
    passId: passId!,
  });
  const review = {
    runId,
    parentPassId: paused.id,
    name: "Check B",
    expectedParentVersion: paused.reviewVersion,
    overrides: [
      {
        resultId: results[1]!.id,
        verdict: null,
        exclude: true,
        note: "Pending.",
      },
    ],
  };
  expect(paused.reviewVersion).toBeTruthy();
  const save = () =>
    app.execute<"runs.review-assessment">("runs.review-assessment", review);
  const first = await save();
  expect(first.judgments[1]?.review?.previousStatus).toBe("unjudged");
  await app.execute("runs.control", { runId, action: "resume" });
  await app.waitForIdle();
  await expect(save()).rejects.toMatchObject({ code: "invalid_state" });
  const final = await app.execute("runs.get", { runId });
  expect(final.selectedAssessmentPassId).toBe(first.id);
  expect(
    final.assessmentPasses?.filter((p) => p.source === "human"),
  ).toHaveLength(1);
});

it("distinguishes a missing eligible answer from an abstention, also on inherited reviews", async () => {
  const { enter, started, release, gate } = barrier();
  const { app, launch, compare, note } = await setup({
    execute: async ({ question }) => {
      if (question.id === "b") {
        enter();
        await gate;
      }
      return { answer: 42, text: "42" };
    },
    judge: async ({ question }) => ({
      verdict: question.id === "a" ? true : null,
    }),
  });
  const score = (runId: string) =>
    app.execute("runs.assess", {
      runId,
      name: "Judge",
      source: "llm",
      judge: { enabled: true, agent },
    });
  const left = await launch();
  await started;
  const early = await score(left).finally(release);
  await app.waitForIdle();
  const right = await launch();
  await app.waitForIdle();
  const full = await score(right);
  const ids = [left, right];
  expect((await compare(ids)).comparable).toBe(false);
  await note(early);
  await note(full);
  expect((await compare(ids)).comparable).toBe(false);
  await note(await score(left));
  expect((await compare(ids)).comparable).toBe(true);
});

it("keeps explicit failed verdicts and deliberate exclusions comparable", async () => {
  const { app, launch, compare } = await setup({
    execute: async ({ question }) => {
      if (question.id === "a")
        throw Object.assign(new Error("No answer"), { code: "target_failure" });
      return { answer: 42, text: "42" };
    },
  });
  const ids = [await launch(), await launch()];
  await app.waitForIdle();
  for (const runId of ids) {
    const view = await app.execute("runs.get", { runId });
    const saved = await app.execute("runs.review-assessment", {
      runId,
      parentPassId: view.selectedAssessmentPassId!,
      name: "Reviewed",
      overrides: [
        { resultId: view.results[0]!.id, verdict: false, note: "No response" },
        {
          resultId: view.results[1]!.id,
          verdict: null,
          exclude: true,
          note: "Disputed",
        },
      ],
    });
    expect(saved.coverage).toMatchObject({
      eligible: 1,
      answered: 0,
      incorrect: 1,
      excluded: 1,
    });
  }
  expect((await compare(ids)).comparable).toBe(true);
});

it("does not infer a judge prompt for human-reviewed failures without an answer", async () => {
  let calls = 0;
  const { app, bank, compare } = await setup({
    execute: async () => {
      throw Object.assign(new Error("No answer"), { code: "target_failure" });
    },
    judge: async () => {
      calls++;
      return { verdict: true };
    },
  });
  const ids: string[] = [];
  for (const target of [externalTarget, { kind: "managed", agent }] as const) {
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      questionIds: ["a"],
      target,
      judge: { enabled: true, agent, evidenceRequirement: "answer" },
    });
    await app.waitForIdle();
    const runId = run.id;
    const { results } = await app.execute("runs.get", { runId });
    await app.execute("runs.review-assessment", {
      runId,
      parentPassId: "original_llm_" + runId,
      name: "Reviewed",
      overrides: [
        { resultId: results[0]!.id, verdict: false, note: "No response" },
      ],
    });
    ids.push(runId);
  }
  const result = await compare(ids);
  expect(calls).toBe(0);
  expect(result.rows.map((row) => row.graded)).toEqual([1, 1]);
  expect(result.warnings).toEqual([]);
  expect(result.comparable).toBe(true);
});

it("compares LLM prompt policies on saved judgments and notes independently of deterministic grading", async () => {
  const { app, bank, launch, compare, note, reopen } = await setup({
    judge: async () => ({ verdict: true }),
  });
  const external = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    target: externalTarget,
  });
  const ids = [external.run.id, await launch()];
  await app.waitForIdle();
  expect((await compare(ids)).comparable).toBe(true);
  const passes = await Promise.all(
    ids.map((runId) =>
      app.execute("runs.assess", {
        runId,
        name: "Judge",
        source: "llm",
        judge: { enabled: true, agent, evidenceRequirement: "answer" },
      }),
    ),
  );
  expect((await compare(ids)).comparable).toBe(false);
  for (const pass of passes) await note(pass);
  expect((await compare(ids)).comparable).toBe(false);

  const historical = passes.map((pass, i) => ({
    ...pass,
    id: "historical" + i,
    judgments: pass.judgments.map(
      ({ request: _request, ...judgment }) => judgment,
    ),
  }));
  const reopened = await reopen(historical);
  for (const { runId, id } of historical)
    await reopened.execute("runs.select-assessment", { runId, passId: id });
  expect((await compare(ids)).comparable).toBe(false);
});

async function setupJev(second?: ReturnType<typeof barrier>) {
  let calls = 0;
  const { app, bank, compare, reopen } = await setup({
    classifier: {
      resolveConnection: async (connectionId) => ({
        connectionId,
        provider: "typesafe",
        settings: {},
        credentialFields: [],
      }),
      evaluate: async (input) => {
        input.onRequest({});
        if (++calls === 2 && second) {
          second.enter();
          await second.gate;
        }
        return {
          request: {},
          response: {},
          model: input.configuration.model,
          checks: {
            answer: {
              choice: "acceptable",
              probabilities: { acceptable: 0.6, incorrect: 0.4 },
              confidence: 0.6,
            },
          },
        };
      },
    },
  });
  await app.execute("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Fixture",
    settings: {},
  });
  async function launchJev() {
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
      jevJudge: { connectionId: "fixture" },
    });
    return { runId: run.id, passId: "original_jev_" + run.id };
  }
  return { app, launchJev, compare, reopen, calls: () => calls };
}

it("compares withheld historical Jev grades separately from binary reprojections", async () => {
  const { app, launchJev, compare, reopen } = await setupJev();
  const legacy: AssessmentPass[] = [];
  for (let i = 0; i < 2; i++) {
    const ref = await launchJev();
    await app.waitForIdle();
    const source = await app.execute("runs.assessment", ref);
    legacy.push(
      measurePass({
        ...source,
        id: "legacy" + i,
        judgments: source.judgments.map((j) => ({ ...j, status: "unjudged" })),
      }),
    );
  }
  const reopened = await reopen(legacy);
  const ids = legacy.map((p) => p.runId);
  for (const { runId, id } of legacy)
    await reopened.execute("runs.select-assessment", { runId, passId: id });
  expect((await compare(ids)).comparable).toBe(true);
  for (const [index, { runId, id }] of legacy.entries()) {
    const projected = await reopened.execute("runs.reproject-jev", {
      runId,
      passId: id,
      name: "Binary",
    });
    expect(projected.coverage.judged).toBe(2);
    await reopened.execute("runs.select-assessment", {
      runId,
      passId: projected.id,
    });
    expect((await compare(ids)).comparable).toBe(index === 1);
  }
});

it("chooses the newest created published score after delayed publication and restart", async () => {
  const { app, launch, bank, compare, reopen } = await setup();
  const runId = await launch(),
    other = await launch();
  await app.waitForIdle();
  const { run } = await app.execute("runs.get", { runId });
  const evaluatorRevisionId = run.manifest.evaluator.id;
  const corrected = await app.execute<"banks.revise">("banks.revise", {
    bankId: bank.bankId,
    name: "Corrected",
    questions: bank.questions.map((q) => ({ ...q, expected: 43 })),
  });
  const preview = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId,
    bankRevisionId: corrected.id,
    publish: false,
  });
  const newer = await app.execute("runs.rescore", {
    runId,
    evaluatorRevisionId,
  });
  await app.execute("runs.publish-score", { runId, scoreSetId: preview.id });
  await reopen();
  const result = await compare([runId, other], evaluatorRevisionId);
  expect(result.comparable).toBe(true);
  expect(result.rows[0]).toMatchObject({
    scoreSetId: newer.id,
    bankRevisionId: bank.id,
    accuracy: 1,
  });
});

it("rejects repeated run IDs even when the comparison includes distinct runs", async () => {
  const { app, launch, compare } = await setup();
  const first = await launch();
  const second = await launch();
  await app.waitForIdle();
  await expect(compare([first, first])).rejects.toThrow(/unique/i);
  await expect(compare([first, second, first])).rejects.toThrow(/unique/i);
  const comparison = await compare([second, first]);
  expect(comparison.rows.map((row) => row.runId)).toEqual([second, first]);
  expect(comparison.comparable).toBe(true);
});

it("keeps incomplete deterministic verdict coverage visible after adding review notes", async () => {
  let fail = true;
  const { app, launch, compare, note } = await setup({
    execute: async ({ question }) => {
      if (fail && question.id === "b")
        throw Object.assign(new Error("No answer"), { code: "target_failure" });
      return { answer: 42, text: "42" };
    },
  });
  const left = await launch();
  await app.waitForIdle();
  fail = false;
  const ids = [left, await launch()];
  await app.waitForIdle();
  expect((await compare(ids)).comparable).toBe(false);
  for (const runId of ids) {
    const { selectedAssessmentPassId } = await app.execute("runs.get", {
      runId,
    });
    await note(
      await app.execute("runs.assessment", {
        runId,
        passId: selectedAssessmentPassId!,
      }),
    );
  }
  const reviewed = await compare(ids);
  expect(reviewed.rows.map((row) => row.graded)).toEqual([1, 2]);
  expect(reviewed.comparable).toBe(false);
});

it("compares equivalent inferred and explicit answer requirements without masking different policies", async () => {
  const { app, launch, compare, note } = await setup({
    judge: async () => ({ verdict: true }),
  });
  const ids = [await launch(), await launch()];
  await app.waitForIdle();
  const score = (
    runId: string,
    evidenceRequirement?: "answer" | "unspecified",
  ) =>
    app.execute<"runs.assess">("runs.assess", {
      runId,
      source: "llm",
      name: "Policy",
      judge: {
        agent: { harness: "codex", model: "fixture" },
        evidenceRequirement,
      },
    });
  const left = await score(ids[0]!);
  const right = await score(ids[1]!, "answer");
  expect(left.configuration.judge?.evidenceRequirement).toBeUndefined();
  expect((await compare(ids)).comparable).toBe(true);
  await note(left);
  await note(right);
  expect((await compare(ids)).comparable).toBe(true);
  await note(await score(ids[1]!, "unspecified"));
  expect((await compare(ids)).comparable).toBe(false);
});

it("compares LLM scores and their reviews when only unused deterministic tolerance differs", async () => {
  const { app, bank, launch, compare, note } = await setup({
    judge: async () => ({ verdict: true }),
  });
  const ids = [await launch(), await launch()];
  await app.waitForIdle();
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId: bank.bankId,
    name: "Tolerance",
    settings: { absoluteTolerance: 1 },
  });
  const evaluator = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: false,
  });
  const score = (runId: string, evaluatorRevisionId?: string) =>
    app.execute<"runs.assess">("runs.assess", {
      runId,
      source: "llm",
      name: "LLM",
      evaluatorRevisionId,
      judge: { agent },
    });
  const left = await score(ids[0]!);
  const right = await score(ids[1]!, evaluator.id);
  expect(left.judgments[0]?.request).toBeDefined();
  expect(left.judgments[0]?.request).toEqual(right.judgments[0]?.request);
  expect((await compare(ids)).comparable).toBe(true);
  await note(left);
  await note(right);
  expect((await compare(ids)).comparable).toBe(true);
});

it("keeps a published mid-run rescore ahead of the original sealed later", async () => {
  const { enter, started, release, gate } = barrier();
  const { app, launch, compare } = await setup({
    execute: async ({ question }) => {
      if (question.id === "b") {
        enter();
        await gate;
      }
      return { answer: 42, text: "42" };
    },
  });
  const runId = await launch();
  await started;
  const { run } = await app.execute("runs.get", { runId });
  const evaluatorRevisionId = run.manifest.evaluator.id;
  const rescore = await app
    .execute("runs.rescore", {
      runId,
      evaluatorRevisionId,
    })
    .finally(release);
  const other = await launch();
  await app.waitForIdle();
  expect((await compare([runId, other])).comparable).toBe(true);
  const result = await compare([runId, other], evaluatorRevisionId);
  expect(result.rows[0]).toMatchObject({ scoreSetId: rescore.id, graded: 1 });
  expect(result.comparable).toBe(false);
  expect(result.warnings).toContainEqual(
    expect.stringMatching(/missing answers/),
  );
});

it("compares human verdicts and later notes on answers excluded before judging", async () => {
  let calls = 0;
  const { app, compare, note } = await setup({
    judge: async () => {
      calls++;
      return { verdict: true };
    },
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Disputed",
    questions: [{ id: "a", text: "a?", expected: 42 }],
    evaluator: {
      referenceDisposition: "needs_review",
      referenceNote: "Check reference",
    },
  });
  const reviews = [];
  for (const target of [externalTarget, { kind: "managed", agent }] as const) {
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      target,
      judge: { enabled: true, agent, evidenceRequirement: "answer" },
    });
    await app.waitForIdle();
    const parent = await app.execute("runs.assessment", {
      runId: run.id,
      passId: "original_llm_" + run.id,
    });
    expect(parent.judgments[0]).toMatchObject({
      status: "excluded",
      attemptId: expect.any(String),
    });
    reviews.push(
      await app.execute("runs.review-assessment", {
        runId: run.id,
        parentPassId: parent.id,
        name: "Restored",
        overrides: [
          {
            resultId: parent.judgments[0]!.resultId,
            verdict: true,
            note: "Reference verified",
          },
        ],
      }),
    );
  }
  expect(calls).toBe(0);
  const ids = reviews.map((p) => p.runId);
  expect(await compare(ids)).toMatchObject({
    comparable: true,
    rows: [{ graded: 1 }, { graded: 1 }],
  });
  for (const review of reviews) await note(review);
  expect((await compare(ids)).comparable).toBe(true);
});

async function pendingJevOriginal() {
  const second = barrier();
  const { app, launchJev, compare, reopen, calls } = await setupJev(second);
  const ref = await launchJev();
  await second.started;
  const pending = await app
    .execute("runs.assessment", ref)
    .finally(second.release);
  await app.waitForIdle();
  const control = await launchJev();
  await app.waitForIdle();
  // An older writer sealed the original before the second classification arrived.
  const {
    request: _request,
    response: _response,
    ...first
  } = pending.judgments[0]!;

  const { resultId, attemptId, evidenceHash, jevAssessmentId } =
    pending.judgments[1]!;
  const slot = {
    resultId,
    attemptId,
    evidenceHash,
    status: "unjudged" as const,
  };
  const ids = [ref.runId, control.runId];
  async function restore(judgments: AssessmentPass["judgments"]) {
    const reopened = await reopen([
      measurePass({ ...pending, status: "completed", judgments }),
    ]);
    for (const selection of [ref, control])
      await reopened.execute("runs.select-assessment", selection);
    return reopened;
  }
  return { first, slot, jevAssessmentId, restore, ref, ids, compare, calls };
}

it("compares a recovered linked Jev classification as a completed grade", async () => {
  const { first, slot, jevAssessmentId, restore, compare, ids } =
    await pendingJevOriginal();
  expect(jevAssessmentId).toBeTruthy();
  await restore([
    first,
    { ...slot, jevAssessmentId, explanation: "No classification returned." },
  ]);
  expect(await compare(ids)).toMatchObject({
    comparable: true,
    rows: [{ graded: 2 }, { graded: 2 }],
  });
});

it("recovers only the pending Jev judgment beside a settled review veto", async () => {
  const { first, slot, restore, ref, ids, compare, calls } =
    await pendingJevOriginal();
  const reopened = await restore([
    { ...first, status: "unjudged", explanation: "Legacy review veto." },
    { ...slot, explanation: "Assessment pending." },
  ]);
  const recovered = await reopened.execute("runs.assessment", ref);
  expect(recovered.judgments).toMatchObject([
    {
      status: "unjudged",
      explanation: "Legacy review veto.",
      jevAssessmentId: first.jevAssessmentId,
    },
    { status: "correct", jevAssessmentId: expect.any(String) },
  ]);
  expect(await compare(ids)).toMatchObject({
    comparable: false,
    rows: [{ graded: 1 }, { graded: 2 }],
  });
  const projected = await reopened.execute("runs.reproject-jev", {
    ...ref,
    name: "Binary",
  });
  expect(projected.coverage.judged).toBe(2);
  await reopened.execute("runs.select-assessment", {
    runId: ref.runId,
    passId: projected.id,
  });
  expect((await compare(ids)).comparable).toBe(true);
  expect((await reopened.execute("runs.assessment", ref)).coverage.judged).toBe(
    1,
  );
  expect(calls()).toBe(4);
});

it.each(["request only", "request and response"])(
  "compares recovered original LLM instructions after restart with %s",
  async (evidence) => {
    const failed = evidence === "request only";
    const { enter, started, release, gate } = barrier();
    const { app, bank, compare, reopen, dataDirectory } = await setup({
      judge: async () => {
        enter();
        await gate;
        return { verdict: true };
      },
    });
    async function launchJudge(
      target: typeof externalTarget | { kind: "managed"; agent: typeof agent },
    ) {
      const { run } = await app.execute("runs.launch", {
        bankRevisionId: bank.id,
        questionIds: ["a"],
        target,
        judge: { enabled: true, agent, evidenceRequirement: "answer" },
      });
      return { runId: run.id, passId: "original_llm_" + run.id };
    }
    const external = await launchJudge(externalTarget);
    await started;
    const db = new DatabaseSync(join(dataDirectory, "workspace.sqlite"));
    let pending;
    try {
      pending = await app.execute("runs.assessment", external);
      if (failed)
        db.exec(
          "CREATE TRIGGER fail_grade BEFORE INSERT ON records WHEN NEW.kind='assessment' BEGIN SELECT RAISE(ABORT,'Fixture grade failure'); END",
        );
      release();
      await app.waitForIdle();
      if (failed) db.exec("DROP TRIGGER fail_grade");
    } finally {
      release();
      db.close();
    }
    const managed = await launchJudge({ kind: "managed", agent });
    await app.waitForIdle();
    // Older originals could be sealed before the judge request was copied in.
    const reopened = await reopen([
      {
        ...pending,
        status: "completed",
        judgments: pending.judgments.map(({ request: _request, ...j }) => j),
      },
    ]);
    for (const ref of [external, managed])
      await reopened.execute("runs.select-assessment", ref);
    const recovered = await reopened.execute("runs.assessment", external);
    expect(recovered.judgments[0]).toMatchObject({
      status: failed ? "error" : "correct",
      request: { observationLevel: "answer-only" },
    });
    expect(recovered.judgments[0]?.response !== undefined).toBe(!failed);
    expect(await compare([external.runId, managed.runId])).toMatchObject({
      comparable: false,
      warnings: expect.arrayContaining([
        expect.stringMatching(/judge policies/),
      ]),
      rows: [{ graded: failed ? 0 : 1 }, { graded: 1 }],
    });
  },
);
