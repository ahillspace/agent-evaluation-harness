import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { evaluatorSettingsSchema } from "../contracts.js";
import { Database } from "../storage/database.js";
import { createApplication } from "./application.js";

const questions = [
  { id: "custom", text: "How many?", expected: 42 },
  { id: "other", text: "How much?", expected: 10 },
];
const broken = {
  mode: "custom" as const,
  code: "return { verdict: input.answer === };",
};
const syntaxError = {
  code: "invalid_input",
  message: expect.stringMatching(/custom.*syntax/i),
};

async function setup(runtime = fixtureRuntime()) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-syntax-"));
  const app = await createApplication({
    dataDirectory,
    runtime,
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return app;
}

it("checks custom syntax even without a case, leaving a rejected override editable", async () => {
  const app = await setup();
  const bank = { name: "Counts", questions };
  await expect(
    app.execute<"banks.create">("banks.create", {
      ...bank,
      evaluator: broken,
    }),
  ).rejects.toMatchObject(syntaxError);
  const { bankId } = await app.execute<"banks.create">("banks.create", bank);
  const draft = await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId,
    name: "Mixed",
    settings: {
      questionOverrides: { custom: broken },
      calibrationExamples: [
        {
          id: "other",
          questionId: "other",
          answer: 10,
          expectedStatus: "correct",
        },
      ],
    },
  });
  const draftId = draft.id;
  await expect(
    app.execute("evaluators.publish", { draftId }),
  ).rejects.toMatchObject(syntaxError);
  const history = await app.execute("banks.get", { bankId });
  expect(history.evaluatorRevisions).toHaveLength(1);
  expect(history.evaluatorDrafts).toEqual([draft]);
  await app.execute<"evaluators.draft">("evaluators.draft", {
    bankId,
    draftId,
    name: draft.name,
    settings: {
      ...draft.settings,
      questionOverrides: {
        custom: { mode: "custom", code: 'throw new Error("compile only");' },
      },
    },
  });
  const published = await app.execute("evaluators.publish", { draftId });
  expect(published.calibration?.passed).toBe(1);
});

it("keeps invalid historical code readable but refuses to activate it", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-syntax-"));
  const open = () =>
    createApplication({ dataDirectory, runtime: fixtureRuntime() });
  let app = await open();
  try {
    const { bankId } = await app.execute<"banks.create">("banks.create", {
      name: "Counts",
      questions,
    });
    const [original] = (await app.execute("banks.get", { bankId }))
      .evaluatorRevisions;
    await app.close();
    const db = new Database(join(dataDirectory, "workspace.sqlite"));
    const legacy = {
      ...original!,
      id: "old",
      number: 2,
      settings: evaluatorSettingsSchema.parse(broken),
    };
    try {
      db.insert("evaluator", legacy);
    } finally {
      db.close();
    }
    app = await open();
    await expect(
      app.execute("evaluators.activate", {
        bankId,
        evaluatorRevisionId: legacy.id,
      }),
    ).rejects.toMatchObject(syntaxError);
    const history = await app.execute("banks.get", { bankId });
    expect(history.bank.activeEvaluatorRevisionId).toBe(original!.id);
    expect(history.evaluatorRevisions).toContainEqual(legacy);
  } finally {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it("checks inherited custom code when a new question makes it applicable", async () => {
  const app = await setup();
  const initial = await app.execute<"banks.create">("banks.create", {
    name: "Overridden",
    questions: questions.slice(0, 1),
    evaluator: { ...broken, questionOverrides: { custom: { mode: "exact" } } },
  });
  const bankId = initial.bankId;
  await expect(
    app.execute("banks.revise", {
      bankId,
      name: "Inherited",
      baseRevisionId: initial.id,
      questions,
    }),
  ).rejects.toThrow(/Question other:.*SyntaxError/);
  const history = await app.execute("banks.get", { bankId });
  expect(history.revisions).toEqual([initial]);
  expect(history.bank.latestRevisionId).toBe(initial.id);
});

it("checks only the selected questions before launching against an older revision", async () => {
  const runtime = fixtureRuntime();
  const resolve = vi.spyOn(runtime, "resolveTarget");
  const execute = vi.spyOn(runtime, "execute");
  const app = await setup(runtime);
  const original = await app.execute<"banks.create">("banks.create", {
    name: "Both",
    questions,
  });
  const bankId = original.bankId;
  const launch = { bankRevisionId: original.id, agent: fixtureAgent };
  const replay = () =>
    app.execute<"runs.launch">("runs.launch", {
      ...launch,
      idempotencyKey: "original",
    });
  const first = await replay();
  await app.waitForIdle();
  await app.execute("banks.revise", {
    bankId,
    name: "First only",
    questions: questions.slice(0, 1),
  });
  const draft = await app.execute("evaluators.draft", {
    bankId,
    name: "Exact for first",
    settings: { ...broken, questionOverrides: { custom: { mode: "exact" } } },
  });
  const active = await app.execute("evaluators.publish", { draftId: draft.id });
  resolve.mockClear();
  execute.mockClear();
  expect((await replay()).run.id).toBe(first.run.id);
  await expect(
    app.execute("runs.launch", {
      ...launch,
      evaluatorRevisionId: active.id,
      questionIds: ["other"],
    }),
  ).rejects.toThrow(/Question other:.*SyntaxError/);
  await expect(
    app.execute("research.launch", {
      baseline: launch,
      researcher: fixtureAgent,
      objective: "Improve answers.",
    }),
  ).rejects.toThrow(/Question other:.*SyntaxError/);
  expect(resolve).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  const subset = await app.execute("runs.launch", {
    ...launch,
    questionIds: ["custom"],
  });
  await app.waitForIdle();
  expect(subset.run.manifest.evaluator.id).toBe(active.id);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("rechecks the bank and active evaluator after validating a revision", async () => {
  const app = await setup();
  const { bankId } = await app.execute<"banks.create">("banks.create", {
    name: "Initial",
    questions,
    evaluator: { mode: "custom", code: "return { verdict: true }" },
  });
  const revise = (name: string) =>
    app.execute("banks.revise", { bankId, name, questions });
  const draft = await app.execute("evaluators.draft", {
    bankId,
    name: "Exact",
    settings: { mode: "exact" },
  });
  const exact = await app.execute("evaluators.publish", {
    draftId: draft.id,
    activate: false,
  });
  const activating = app.execute("evaluators.activate", {
    bankId,
    evaluatorRevisionId: exact.id,
  });
  const editing = expect(revise("Stale evaluator")).rejects.toMatchObject({
    code: "conflict",
  });
  await Promise.all([activating, editing]);
  const first = revise("First");
  const competing = expect(revise("Stale bank")).rejects.toMatchObject({
    code: "conflict",
  });
  await Promise.all([first, competing]);
  const history = await app.execute("banks.get", { bankId });
  expect(history.bank.activeEvaluatorRevisionId).toBe(exact.id);
  expect(history.revisions.map((r) => r.name)).toEqual(["Initial", "First"]);
});

it.each([
  {
    issue: "invalid syntax",
    settings: { ...broken, questionOverrides: { custom: { mode: "exact" } } },
    beforeResolution: true,
    expected: /Question other:.*SyntaxError/,
  },
  {
    issue: "unsupported evidence",
    settings: {
      mode: "custom",
      code: "return { verdict: true }",
      evidenceRequirement: "internal-activity",
      questionOverrides: { custom: { mode: "exact" } },
    },
    beforeResolution: false,
    expected: /Question other:.*cannot inspect internal agent activity/i,
  },
  {
    issue: "incompatible managed answer format",
    settings: { questionOverrides: { other: { mode: "exact" } } },
    beforeResolution: true,
    expected: /Question other.*reference spelling.*exact mode/,
  },
])(
  "checks only selected failed slots for $issue in a frozen grader",
  async ({ settings, expected, beforeResolution }) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-syntax-"));
    const runtime = fixtureRuntime({
      execute: async () => {
        throw Object.assign(new Error("Original target failed"), {
          code: "target_failure",
        });
      },
    });
    let app = await createApplication({ dataDirectory, runtime });
    onTestFinished(async () => {
      await app.close();
      await rm(dataDirectory, { recursive: true, force: true });
    });
    const bank = await app.execute<"banks.create">("banks.create", {
      name: "Counts",
      questions: [
        questions[0]!,
        {
          ...questions[1]!,
          expected: { type: "numeric", value_type: "integer", value: "42.0" },
        },
      ],
    });
    const { run } = await app.execute<"runs.launch">("runs.launch", {
      bankRevisionId: bank.id,
      agent: fixtureAgent,
    });
    await app.waitForIdle();
    await app.close();
    // A previous release could freeze unsupported graders before any slot answered.
    const runId = "historical";
    const db = new Database(join(dataDirectory, "workspace.sqlite"));
    try {
      const source = db.require("run", run.id);
      source.manifest.evaluator.settings =
        evaluatorSettingsSchema.parse(settings);
      db.insert("run", { ...source, id: runId });
      for (const slot of db.list("result", { runId: run.id }))
        db.insert("result", {
          ...slot,
          id: slot.questionId,
          runId,
          attemptIds: [],
        });
    } finally {
      db.close();
    }
    const next = fixtureRuntime();
    const resolve = vi.spyOn(next, "resolveTarget");
    const execute = vi.spyOn(next, "execute");
    app = await createApplication({ dataDirectory, runtime: next });
    const before = await app.execute("runs.get", { runId });
    expect(before.results.map((r) => r.status)).toEqual(["failed", "failed"]);
    const retry = {
      runId,
      idempotencyKey: "retry",
      acknowledgeDuplicateWork: true,
    };
    await expect(app.execute("runs.retry-failed", retry)).rejects.toThrow(
      expected,
    );
    if (beforeResolution) expect(resolve).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect((await app.execute("workspace.get", {})).totalRuns).toBe(2);
    const resultIds = before.results
      .filter((r) => r.questionId === "custom")
      .map((r) => r.id);
    const linked = await app.execute("runs.retry-failed", {
      ...retry,
      resultIds,
    });
    await app.waitForIdle();
    expect(linked.run.manifest).toEqual(before.run.manifest);
    expect(linked.run.retryOf).toEqual({ runId, resultIds });
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await app.execute("runs.get", { runId })).results).toEqual(
      before.results,
    );
  },
);

it("rolls back a correction if the finding is dismissed during validation", async () => {
  const app = await setup();
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Initial",
    questions,
    evaluator: { mode: "custom", code: "return { verdict: true }" },
  });
  const bankId = bank.bankId;
  const { id: findingId } = await app.execute("banks.report-finding", {
    bankId,
    bankRevisionId: bank.id,
    questionId: "custom",
    kind: "reference",
    title: "Check value",
  });
  const correction = expect(
    app.execute("banks.resolve-finding", {
      findingId,
      status: "accepted",
      expected: 23,
    }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await Promise.all([
    correction,
    app.execute("banks.resolve-finding", { findingId, status: "dismissed" }),
  ]);
  expect((await app.execute("banks.get", { bankId })).revisions).toEqual([
    bank,
  ]);
  expect((await app.execute("banks.findings", { bankId }))[0]?.status).toBe(
    "dismissed",
  );
});
