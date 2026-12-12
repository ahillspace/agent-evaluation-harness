import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  fixtureAgent as agent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import type { Json, PublicQuestion, RuntimePort } from "../contracts.js";
import { validateSubmittedAnswer } from "../contracts/answer-format.js";
import { createApplication } from "./application.js";

async function setup(overrides: Partial<RuntimePort> = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-public-"));
  const app = await createApplication({
    dataDirectory,
    runtime: fixtureRuntime(overrides),
  });
  onTestFinished(async () => {
    await app.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return app;
}

const table = {
  type: "table",
  columns: [{ name: "score", type: "integer" }],
  rows: [{ score: 91 }, { score: 79 }],
};
const scalar = { type: "numeric", value: 42 };

it("round-trips typed numeric spellings when revising a bank or correcting an unrelated answer", async () => {
  const app = await setup({
    execute: async ({ question }) => ({
      answer: question.id === "rows" ? [{ score: 42 }] : 42,
      text: "Done",
    }),
  });
  const integer = { type: "numeric", value_type: "integer", value: "42.0" };
  const scores = { ...table, rows: [{ score: "4.2e1" }] };
  const { bankId } = await app.execute("banks.create", {
    name: "Totals",
    questions: [
      { id: "total", text: "Total?", expected: integer },
      { id: "rows", text: "Scores?", expected: scores },
      { id: "other", text: "Count?", expected: 1 },
    ],
  });
  const [saved] = (await app.execute("banks.get", { bankId })).revisions;
  const questions = saved!.questions;
  expect(questions.map((q) => q.expected)).toEqual([integer, scores, 1]);
  const renamed = await app.execute("banks.revise", {
    bankId,
    name: "Renamed",
    questions,
  });
  expect(renamed.questions).toEqual(questions);
  const finding = await app.execute("banks.report-finding", {
    bankId,
    bankRevisionId: renamed.id,
    questionId: "other",
    kind: "reference",
    title: "Correct the count",
  });
  const { bankRevision } = await app.execute("banks.resolve-finding", {
    findingId: finding.id,
    status: "accepted",
    expected: 2,
  });
  expect(bankRevision?.questions).toEqual([
    ...questions.slice(0, 2),
    { ...questions[2], expected: 2 },
  ]);
  expect(validateSubmittedAnswer(questions[0]!.answerFormat!, "42.0").ok).toBe(
    false,
  );
  expect(
    validateSubmittedAnswer(questions[1]!.answerFormat!, scores.rows).ok,
  ).toBe(false);
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bankRevision!.id,
    questionIds: ["total", "rows"],
    agent,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(
    view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["correct", "correct"]);
});

it("checks typed numeric representability without relaxing authored formats or raw values", async () => {
  const app = await setup();
  const answerFormat = {
    type: "scalar",
    valueType: "integer",
    nullable: false,
  } as const;
  const publish = (expected: Json) =>
    app.execute("banks.create", {
      name: "Counts",
      questions: [{ id: "q", text: "How many?", expected, answerFormat }],
    });
  const expected = { type: "numeric", value: "9007199254740993.0" };
  expect((await publish(expected)).questions[0]).toMatchObject({
    answerFormat,
    expected,
  });
  for (const invalid of [
    "42.0",
    null,
    { type: "numeric", value: "42.5" },
    { type: "string", value: "42.0" },
  ])
    await expect(publish(invalid)).rejects.toMatchObject({
      code: "invalid_input",
    });
  const tooLarge = {
    type: "numeric",
    value_type: "integer",
    value: "9".repeat(1050) + "e1000",
  };
  await expect(
    app.execute("banks.create", {
      name: "Too large",
      questions: [{ id: "q", text: "Count?", expected: tooLarge }],
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
});

it("only sends effective public ordering keys and describes enforced top-k ranking", async () => {
  const seen = new Map<string, PublicQuestion>();
  const app = await setup({
    execute: async ({ question }) => {
      seen.set(question.id, question);
      return { answer: table.rows, text: "Done" };
    },
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Ordering",
    questions: [
      {
        id: "override",
        text: "Rows",
        expected: { ...table, ordered: true, order_by: ["PRIVATE"] },
      },
      { id: "rank", text: "Rank", expected: table },
      { id: "raw", text: "Object", expected: { ordered: true } },
    ],
    evaluator: {
      questionOverrides: {
        override: { orderBy: ["score"] },
        rank: {
          tableOrder: "unordered",
          topK: {
            count: 2,
            referenceComplete: true,
            orderBy: [{ column: "score", direction: "desc" }],
          },
        },
      },
    },
  });
  await app.execute("runs.launch", { bankRevisionId: bank.id, agent });
  await app.waitForIdle();
  expect(seen.get("override")?.evaluationGuidance).toContain("by score");
  expect(seen.get("rank")?.evaluationGuidance).toMatch(/score desc/);
  expect(seen.get("rank")?.evaluationGuidance).not.toMatch(
    /does not affect|\b2\b/,
  );
  expect(seen.get("raw")?.evaluationGuidance).not.toMatch(/row order/i);
  expect(JSON.stringify([...seen.values()])).not.toMatch(
    /PRIVATE|\b91\b|\b79\b/,
  );
});

it("describes JSON list equality instead of applying table and text settings", async () => {
  const app = await setup();
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Lists",
    questions: ["ordered", "unordered"].map((id) => ({
      id,
      text: "List",
      expected: ["A", "A", "B"],
      answerFormat: { type: "list" as const, itemType: "string" as const },
    })),
    evaluator: {
      tableOrder: "unordered",
      duplicateRows: "distinct",
      questionOverrides: { unordered: { arrayOrderMatters: false } },
    },
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  const [ordered, unordered] = run.manifest.questions.map(
    (q) => q.evaluationGuidance,
  );
  expect(ordered).toMatch(/order matters/i);
  expect(unordered).toMatch(/order does not matter/i);
  for (const guidance of [ordered, unordered]) {
    expect(guidance).toMatch(/strings.*exact/i);
    expect(guidance).toMatch(/duplicate/i);
    expect(guidance).not.toMatch(
      /row|case insensitive|whitespace is normalized/i,
    );
  }
});

it("keeps full-length author guidance and the generated rules through original judging", async () => {
  const authored = "X".repeat(10000);
  let target: PublicQuestion | undefined, judge: PublicQuestion | undefined;
  const app = await setup({
    execute: async ({ question }) => {
      target = question;
      return { answer: 42, text: "Done" };
    },
    judge: async ({ question }) => {
      judge = question;
      return { verdict: true };
    },
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Long",
    questions: [
      {
        id: "q",
        text: "Value",
        expected: scalar,
        evaluationGuidance: authored,
      },
    ],
  });
  await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    judge: { enabled: true, agent },
  });
  await app.waitForIdle();
  expect(target?.evaluationGuidance?.startsWith(authored + "\n")).toBe(true);
  expect(judge?.evaluationGuidance?.length).toBe(
    target?.evaluationGuidance?.length,
  );
});

it("grades supported explicit modes against submitted values and rejects ignored table policies", async () => {
  const app = await setup({
    execute: async ({ question }) => ({
      answer:
        question.id === "t"
          ? table.rows
          : question.id === "date"
            ? "2026-03-04"
            : 42,
      text: "Done",
    }),
  });
  const questions = [
    { id: "t", text: "Rows", expected: table },
    { id: "n", text: "Number", expected: scalar },
    { id: "numeric", text: "Numeric", expected: scalar },
    {
      id: "date",
      text: "Date",
      expected: { type: "string", value: "2026-03-04" },
    },
  ];
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Explicit",
    questions,
    evaluator: {
      mode: "exact",
      questionOverrides: {
        t: { mode: "json" },
        numeric: { mode: "numeric" },
        date: { mode: "text", dateComparison: "calendar_date" },
      },
    },
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(
    run.manifest.questions.find((q) => q.id === "n")?.evaluationGuidance,
  ).not.toMatch(/array|row|tolerance/i);
  expect(
    view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["correct", "correct", "correct", "correct"]);
  await expect(
    app.execute("banks.create", {
      name: "Ignored",
      questions,
      evaluator: {
        questionOverrides: {
          t: {
            mode: "json",
            sortOrder: [{ column: "score", direction: "desc" }],
          },
        },
      },
    }),
  ).rejects.toThrow(/Auto/);
});

it("checks required reference spelling against the managed submission format before admission", async () => {
  let calls = 0;
  const app = await setup({
    execute: async ({ target }) => {
      calls++;
      return { answer: target.kind === "external" ? "42.0" : 42, text: "Done" };
    },
  });
  const expected = { type: "numeric", value_type: "integer", value: "42.0" };
  const padded = { ...expected, value: " 42 " };
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Integer spelling",
    questions: [
      { id: "exact", text: "Value", expected },
      { id: "numeric", text: "Value", expected },
      { id: "text", text: "Value", expected },
      { id: "trim", text: "Value", expected: padded },
      { id: "preserve", text: "Value", expected: padded },
      {
        id: "json",
        text: "Rows",
        expected: { ...table, rows: [{ score: "42.0" }] },
      },
    ],
    evaluator: {
      mode: "exact",
      questionOverrides: {
        numeric: { mode: "numeric" },
        text: { mode: "text" },
        trim: { mode: "text" },
        preserve: { mode: "text", trimWhitespace: false },
        json: { mode: "json" },
      },
    },
  });
  const format = bank.questions[0]!.answerFormat!;
  expect(validateSubmittedAnswer(format, "42.0").ok).toBe(false);
  expect(validateSubmittedAnswer(format, 42).ok).toBe(true);
  for (const id of ["exact", "json", "text", "preserve"])
    await expect(
      app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
        questionIds: [id],
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/reference.*format/i),
    });
  expect(calls).toBe(0);
  const managed = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds: ["numeric", "trim"],
  });
  const external = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    questionIds: ["exact"],
    target: {
      kind: "external",
      name: "Fixture",
      adapterId: "fixture",
      adapterVersion: 1,
      configuration: {},
    },
  });
  await app.waitForIdle();
  for (const { run } of [managed, external]) {
    const view = await app.execute("runs.get", { runId: run.id });
    expect(
      view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
    ).toEqual(run.manifest.questions.map(() => "correct"));
  }
});

it("rejects managed selectors that cannot return the collection required by the evaluator", async () => {
  const app = await setup();
  const list = { type: "list", itemType: "integer" } as const;
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Selected shape",
    questions: [
      ...["exact", "json", "text", "auto"].map((id) => ({
        id,
        text: "Scores",
        expected: table,
      })),
      { id: "row", text: "Rows", expected: table },
      { id: "item", text: "IDs", expected: [1, 2], answerFormat: list },
      { id: "single", text: "IDs", expected: [1], answerFormat: list },
      {
        id: "state",
        text: "Status",
        expected: { type: "empty_table" },
        answerFormat: { type: "list", itemType: "string" },
      },
      {
        id: "booleanReason",
        text: "Status",
        expected: { type: "empty_table" },
        answerFormat: {
          type: "table",
          columns: [
            { name: "type", type: "string" },
            { name: "reason", type: "boolean" },
          ],
        },
      },
      {
        id: "strict",
        text: "Names",
        expected: ["A"],
        answerFormat: { type: "list", itemType: "string" },
      },
    ],
    evaluator: {
      answerPath: "/0/score",
      questionOverrides: {
        exact: { mode: "exact" },
        json: { mode: "json" },
        text: { mode: "text" },
        row: { answerPath: "/0" },
        item: { answerPath: "/0", mode: "json" },
        single: { answerPath: "", unwrapSingleton: true },
        state: { answerPath: "/0" },
        booleanReason: { answerPath: "/0" },
        strict: {
          answerPath: "/0",
          mode: "json",
          representationPolicy: "strict",
        },
      },
    },
  });
  for (const { id } of bank.questions)
    await expect(
      app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
        questionIds: [id],
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/collection/i),
    });
  expect((await app.execute("runs.list", {})).total).toBe(0);
});

it("keeps viable collection representations after selection and singleton unwrapping", async () => {
  const state = [
    { type: "empty_table", reason: "2026-12-11", explanation: "12" },
  ];
  const app = await setup({
    execute: async ({ question }) => ({
      answer: {
        nested: [[1]],
        encoded: ['["A"]'],
        state,
        many: [1, 2],
      }[question.id]!,
      text: "Done",
    }),
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Selected collections",
    questions: [
      {
        id: "nested",
        text: "IDs",
        expected: [1],
        answerFormat: { type: "list", itemType: "json" },
      },
      {
        id: "encoded",
        text: "Names",
        expected: ["A"],
        answerFormat: { type: "list", itemType: "string" },
      },
      {
        id: "many",
        text: "IDs",
        expected: [1, 2],
        answerFormat: { type: "list", itemType: "integer" },
      },
      {
        id: "state",
        text: "Status",
        expected: { type: "empty_table" },
        answerFormat: {
          type: "table",
          columns: [
            { name: "type", type: "string" },
            { name: "reason", type: "date" },
            { name: "explanation", type: "integer" },
          ],
        },
      },
    ],
    evaluator: {
      unwrapSingleton: true,
      questionOverrides: {
        nested: { mode: "exact" },
        encoded: { answerPath: "/0", mode: "json" },
        state: { answerPath: "/0" },
      },
    },
  });
  const stateFormat = bank.questions.find(
    (q) => q.id === "state",
  )!.answerFormat!;
  expect(validateSubmittedAnswer(stateFormat, state).ok).toBe(true);
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(
    view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["correct", "correct", "correct", "correct"]);
});

it("checks managed collection paths without rejecting escaped public keys", async () => {
  const app = await setup({
    execute: async () => ({ answer: [{ "a/b": 1 }], text: "Done" }),
  });
  const reference = {
    type: "table",
    columns: [{ name: "a/b", type: "integer" }],
    rows: [{ "a/b": 1 }],
  };
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Nested paths",
    questions: [
      { id: "row", text: "Rows", expected: reference },
      { id: "missing", text: "Rows", expected: reference },
      {
        id: "list",
        text: "Numbers",
        expected: [1],
        answerFormat: { type: "list", itemType: "integer" },
      },
    ],
    evaluator: {
      mode: "custom",
      code: "return { verdict: input.answer === 1 };",
      questionOverrides: {
        row: { answerPath: "/0/a~1b" },
        missing: { answerPath: "/0/missing" },
        list: { answerPath: "/10000" },
      },
    },
  });
  for (const id of ["missing", "list"])
    await expect(
      app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
        questionIds: [id],
      }),
    ).rejects.toThrow(/answer path/i);
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds: ["row"],
  });
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  const verdict = view.scoreSets[0]?.assessments[0]?.deterministic;
  expect(verdict?.status, verdict?.explanation).toBe("correct");
});

it("rejects impossible managed paths only for selected gradable questions and permits external wrappers", async () => {
  let calls = 0;
  const app = await setup({
    execute: async ({ question, target }) => {
      calls++;
      return {
        answer:
          target.kind === "external" || question.id === "raw"
            ? { result: 42 }
            : 42,
        text: "Done",
      };
    },
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Paths",
    questions: [
      { id: "raw", text: "Value", expected: 42 },
      ...["root", "scalar", "excluded"].map((id) => ({
        id,
        text: "Value",
        expected: scalar,
      })),
    ],
    evaluator: {
      answerPath: "/result",
      questionOverrides: {
        root: { answerPath: "" },
        excluded: {
          referenceDisposition: "needs_review",
          referenceNote: "Check",
        },
      },
    },
  });
  await expect(
    app.execute("runs.launch", { bankRevisionId: bank.id, agent }),
  ).rejects.toThrow(/scalar.*path/i);
  expect(calls).toBe(0);
  await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
    questionIds: ["raw", "root", "excluded"],
  });
  await app.waitForIdle();
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    questionIds: ["scalar"],
    target: {
      kind: "external",
      name: "Fixture",
      adapterId: "fixture",
      adapterVersion: 1,
      configuration: {},
    },
  });
  await app.waitForIdle();
  expect(calls).toBe(4);
  const view = await app.execute("runs.get", { runId: run.id });
  expect(view.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
    "correct",
  );
});

it("describes managed collection selection without revealing private cardinality", async () => {
  const app = await setup({
    execute: async ({ question }) => ({
      answer:
        question.id === "many"
          ? ["East", "West"]
          : question.id === "root"
            ? ["East"]
            : ['["East"]'],
      text: "Done",
    }),
  });
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Selection",
    questions: ["one", "many", "selected", "root"].map((id) => ({
      id,
      text: "Regions?",
      expected: id === "many" ? ["East", "West"] : ["East"],
      answerFormat: { type: "list" as const, itemType: "string" as const },
    })),
    evaluator: {
      questionOverrides: {
        one: { unwrapSingleton: true },
        many: { unwrapSingleton: true },
        selected: { answerPath: "/0" },
      },
    },
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    agent,
  });
  const [one, many, selected, root] = run.manifest.questions.map(
    (q) => q.evaluationGuidance,
  );
  expect(one).toEqual(many);
  expect(one).toMatch(/if.*one item.*JSON string/i);
  expect(selected).toMatch(/\/0.*JSON string/);
  expect(root).not.toMatch(/one item|\/0/);
  expect([one, selected].join(" ")).not.toMatch(/East|West/);
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(
    view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["correct", "correct", "correct", "correct"]);
  const external = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    questionIds: ["selected"],
    target: {
      kind: "external",
      name: "Fixture",
      adapterId: "fixture",
      adapterVersion: 1,
      configuration: {},
    },
  });
  expect(external.run.manifest.questions[0]?.evaluationGuidance).toEqual(root);
});

it.each([{ answerPath: "/0" }, { unwrapSingleton: true }])(
  "explains literal collection spelling for Text with %j",
  async (selection) => {
    const app = await setup({
      execute: async ({ question }) => ({
        answer: [
          question.id === "compact" ? '["East","West"]' : '["East", "West"]',
        ],
        text: "Done",
      }),
    });
    const bank = await app.execute<"banks.create">("banks.create", {
      name: "Collection spelling",
      questions: ["compact", "spaced", "auto", "json"].map((id) => ({
        id,
        text: "Regions?",
        expected: ["East", "West"],
        answerFormat: { type: "list", itemType: "string" } as const,
      })),
      evaluator: {
        mode: "text",
        ...selection,
        questionOverrides: { auto: { mode: "auto" }, json: { mode: "json" } },
      },
    });
    const { run } = await app.execute("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    await app.waitForIdle();
    const view = await app.execute("runs.get", { runId: run.id });
    expect(
      view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
    ).toEqual(["correct", "incorrect", "correct", "correct"]);
    const [compact, spaced, auto, json] = run.manifest.questions.map(
      (q) => q.evaluationGuidance,
    );
    expect(compact).toEqual(spaced);
    expect(compact).toMatch(/compact JSON.*whitespace.*keys.*UTF-16/);
    expect(compact).not.toMatch(/East|West/);
    for (const guidance of [auto, json])
      expect(guidance).not.toMatch(/compact JSON/);
  },
);

it("requires public instructions for private JSON list paths before managed launch", async () => {
  const app = await setup({
    execute: async ({ question }) => ({
      answer: [{ [question.id]: ["Private value"] }],
      text: "Done",
    }),
  });
  const fields = ["east", "west", "a/b"];
  const bank = await app.execute<"banks.create">("banks.create", {
    name: "Selected fields",
    questions: fields.map((id) => ({
      id,
      text: "Return the region names.",
      expected: ["Private value"],
      answerFormat: { type: "list" as const, itemType: "json" as const },
    })),
    evaluator: {
      questionOverrides: {
        east: { answerPath: "/0/east" },
        west: { answerPath: "/0/west" },
        "a/b": { answerPath: "/0/a~1b" },
      },
    },
  });
  for (const id of fields) {
    await expect(
      app.execute("runs.launch", {
        bankRevisionId: bank.id,
        agent,
        questionIds: [id],
      }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/public.*JSON Pointer/i),
    });
  }
  expect((await app.execute("runs.list", {})).total).toBe(0);
  const external = await app.execute("runs.launch", {
    bankRevisionId: bank.id,
    questionIds: ["east"],
    target: {
      kind: "external",
      name: "Fixture",
      adapterId: "fixture",
      adapterVersion: 1,
      configuration: {},
    },
  });
  expect(external.run.manifest.questions[0]?.evaluationGuidance).not.toContain(
    "/0/east",
  );
  const corrected = await app.execute("banks.revise", {
    bankId: bank.bankId,
    name: bank.name,
    questions: bank.questions.map((q, i) => ({
      ...q,
      evaluationGuidance: `Place the result at ${JSON.stringify(["/0/east", "/0/west", "/0/a~1b"][i])}.`,
    })),
  });
  const { run } = await app.execute("runs.launch", {
    bankRevisionId: corrected.id,
    agent,
  });
  const instructions = run.manifest.questions.map((q) => q.evaluationGuidance);
  expect(instructions[0]).toContain("/0/east");
  expect(instructions[0]).not.toContain("/0/west");
  expect(instructions[1]).toContain("/0/west");
  expect(instructions[1]).not.toContain("/0/east");
  expect(instructions[2]).toContain("/0/a~1b");
  expect(instructions.join(" ")).not.toContain("Private value");
  await app.waitForIdle();
  const view = await app.execute("runs.get", { runId: run.id });
  expect(
    view.scoreSets[0]?.assessments.map((a) => a.deterministic.status),
  ).toEqual(["correct", "correct", "correct"]);
});

it("rejects array-valued numeric declarations before publication", async () => {
  const app = await setup();
  const publish = (value_type: Json) =>
    app.execute("banks.create", {
      name: "Amounts",
      questions: [
        {
          id: "q",
          text: "Amount?",
          expected: { type: "numeric", value_type, value: 2.5 },
        },
      ],
    });
  for (const type of [["integer"], ["decimal"]])
    await expect(publish(type)).rejects.toThrow(/value_type/);
  expect((await app.execute("workspace.get", {})).banks).toHaveLength(0);
  await expect(publish("decimal")).resolves.toMatchObject({
    questions: [{ answerFormat: { valueType: "decimal" } }],
  });
});

it.each(["id", "text"] as const)(
  "rejects blank question %s without trimming authored content",
  async (field) => {
    const app = await setup();
    const question = { id: " q ", text: " Count?\n", expected: "" };
    const invalid = {
      name: "Orders",
      questions: [{ ...question, [field]: " \t\n\u00a0" }],
    };
    await expect(app.execute("banks.create", invalid)).rejects.toMatchObject({
      issues: [{ path: ["questions", 0, field] }],
    });
    const valid = await app.execute<"banks.create">("banks.create", {
      name: "Orders",
      questions: [question],
    });
    expect(valid.questions[0]).toMatchObject(question);
    await expect(
      app.execute("banks.revise", { ...invalid, bankId: valid.bankId }),
    ).rejects.toMatchObject({ issues: [{ path: ["questions", 0, field] }] });
    expect(
      (await app.execute("banks.get", { bankId: valid.bankId })).revisions,
    ).toHaveLength(1);
  },
);
