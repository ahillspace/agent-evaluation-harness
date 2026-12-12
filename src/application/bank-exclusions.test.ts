import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fixtureRuntime } from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";

it("requires review before applying an accepted exclusion to a changed task", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-exclusions-"));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const question = { id: "q1", text: "Quantity?", expected: 3 };
  const { id, name, bankId } = await app.execute<"banks.create">(
    "banks.create",
    {
      name: "Orders",
      questions: [question],
    },
  );
  const finding = await app.execute("banks.report-finding", {
    bankId,
    bankRevisionId: id,
    questionId: "q1",
    kind: "reference",
    title: "Quantity unavailable",
  });
  const { evaluator } = await app.execute("banks.resolve-finding", {
    findingId: finding.id,
    status: "accepted",
    exclude: true,
  });
  const corrected = await app.execute("banks.revise", {
    bankId,
    name,
    questions: [{ ...question, expected: 4 }],
  });
  const change = {
    bankId,
    name,
    baseRevisionId: corrected.id,
    questions: [{ ...question, text: "How many customers?" }],
  };
  await expect(app.execute("banks.revise", change)).rejects.toThrow(
    /q1.*Quantity unavailable/,
  );
  for (const field of ["context", "evaluationGuidance"])
    await expect(
      app.execute("banks.revise", {
        ...change,
        questions: [{ ...question, [field]: "Wholesale only" }],
      }),
    ).rejects.toThrow(/q1/);
  await expect(
    app.execute("banks.revise", {
      ...change,
      retainExclusionsForEvaluatorId: "stale",
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  const accepted = await app.execute<"banks.revise">("banks.revise", {
    ...change,
    retainExclusionsForEvaluatorId: evaluator!.id,
  });
  const detail = await app.execute("banks.get", { bankId });
  expect(detail.revisions).toHaveLength(3);
  expect(detail.bank.latestRevisionId).toBe(accepted.id);
  expect(detail.bank.activeEvaluatorRevisionId).toBe(evaluator!.id);
});

it("requires review for inherited bank exclusions except where explicitly overridden", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-exclusions-"));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const { bankId, name, questions } = await app.execute<"banks.create">(
    "banks.create",
    {
      name: "Orders",
      questions: ["held", "usable"].map((id) => ({
        id,
        text: "Quantity?",
        expected: 3,
      })),
      evaluator: {
        referenceDisposition: "needs_review",
        referenceNote: "Check source",
        questionOverrides: {
          held: { caseSensitive: true },
          usable: { referenceDisposition: "usable" },
        },
      },
    },
  );
  const revision = await app.execute<"banks.revise">("banks.revise", {
    bankId,
    name,
    questions: questions.map((q) =>
      q.id === "usable" ? { ...q, text: "Count?" } : q,
    ),
  });
  const update = {
    bankId,
    name,
    baseRevisionId: revision.id,
    questions: revision.questions.map((q) => ({ ...q, text: "New task?" })),
  };
  await expect(app.execute("banks.revise", update)).rejects.toThrow(
    /held - Check source/,
  );
  const { bank } = await app.execute("banks.get", { bankId });
  await expect(
    app.execute("banks.revise", {
      ...update,
      retainExclusionsForEvaluatorId: bank.activeEvaluatorRevisionId,
    }),
  ).resolves.toMatchObject({ number: 3 });
});

it("reviews changes to the published answer format but allows equivalent derivation", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-exclusions-"));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const question = {
    id: "q",
    text: "Count?",
    expected: { type: "numeric", value: 3, value_type: "integer" },
  };
  const { bankId, name } = await app.execute<"banks.create">("banks.create", {
    name: "Orders",
    questions: [question],
    evaluator: {
      referenceDisposition: "needs_review",
      referenceNote: "Review source",
    },
  });
  const corrected = await app.execute<"banks.revise">("banks.revise", {
    bankId,
    name,
    questions: [{ ...question, expected: { ...question.expected, value: 4 } }],
  });
  const change = { bankId, name, baseRevisionId: corrected.id };
  const explicit = {
    ...question,
    answerFormat: {
      type: "scalar" as const,
      valueType: "integer" as const,
      nullable: false,
    },
  };
  for (const revised of [
    explicit,
    { ...question, expected: 3 },
    { ...question, expected: { type: "numeric", value: 3 } },
  ]) {
    await expect(
      app.execute<"banks.revise">("banks.revise", {
        ...change,
        questions: [revised],
      }),
    ).rejects.toThrow(/q - Review source/);
  }
  const { bank } = await app.execute("banks.get", { bankId });
  await expect(
    app.execute<"banks.revise">("banks.revise", {
      ...change,
      questions: [explicit],
      retainExclusionsForEvaluatorId: bank.activeEvaluatorRevisionId,
    }),
  ).resolves.toMatchObject({ number: 3 });
});

it("reviews excluded tables when their effective ordering changes", async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-exclusions-"));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(),
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const expected = {
    type: "table",
    columns: [{ name: "n", type: "integer" }],
    rows: [{ n: 1 }, { n: 2 }],
    ordered: false,
  };
  const question = { id: "q", text: "List values", expected };
  const masked = { ...question, id: "masked" };
  const { bankId, name } = await app.execute<"banks.create">("banks.create", {
    name: "Table",
    questions: [question, masked],
    evaluator: {
      referenceDisposition: "needs_review",
      referenceNote: "Order unspecified",
      questionOverrides: { masked: { tableOrder: "unordered" } },
    },
  });
  const ordered = { ...expected, ordered: true };
  await app.execute("banks.revise", {
    bankId,
    name,
    questions: [question, { ...masked, expected: ordered }],
  });
  await expect(
    app.execute("banks.revise", {
      bankId,
      name,
      questions: [{ ...question, expected: ordered }, masked],
    }),
  ).rejects.toThrow(/q - Order unspecified/);
});
