import { expect, it } from "vitest";
import { evaluatorSettingsSchema, type Json } from "../contracts.js";
import { deriveAnswerFormat } from "../contracts/answer-format.js";
import { grade } from "./scoring.js";
import { validateReference } from "./typed-answers.js";

const settings = (value: unknown) => evaluatorSettingsSchema.parse(value);
const names = (items: string[], type = "string") => ({
  type: "table",
  columns: [{ name: "name", type }],
  rows: items.map((name) => ({ name })),
});
const byName = { column: "name", direction: "asc" };
const top = { count: 1, referenceComplete: true, orderBy: [byName] };
const gradeRows = (table: Json, answer: Json, rules: unknown) =>
  grade(table, answer, settings(rules), deriveAnswerFormat(table));

it("requires supported sorting locales at validation and grading", async () => {
  const table = names(["ä", "z"]);
  const policy = { topK: top, collation: { locale: "zz-ZZ" } };
  expect(() => validateReference(table, settings(policy))).toThrow(/locale/i);
  expect((await gradeRows(table, ["ä"], policy)).status).toBe("error");
  expect(
    (
      await gradeRows(table, ["ä"], {
        ...policy,
        collation: { locale: "en-US" },
      })
    ).status,
  ).toBe("correct");
});

const orderBy = [{ column: "score", direction: "desc" }, byName];
it.each([{ sortOrder: orderBy }, { topK: { ...top, count: 2, orderBy } }])(
  "uses source ties for secondary keys with %j",
  async (ordering) => {
    const rows = [
      { name: "Z", score: 12.344 },
      { name: "A", score: 12.341 },
    ];
    const table = {
      type: "table",
      columns: [...names([]).columns, { name: "score", type: "decimal" }],
      rows: "topK" in ordering ? [...rows, rows[1]!] : rows,
    };
    const policy = { ...ordering, decimalPlaces: 2 };
    const rounded = rows.map((row) => ({ ...row, score: 12.34 }));
    expect((await gradeRows(table, rounded, policy)).status).toBe("correct");
    expect((await gradeRows(table, rounded.toReversed(), policy)).status).toBe(
      "incorrect",
    );
    const inverted = [
      { name: "Z", score: 12.341 },
      { name: "A", score: 12.344 },
    ];
    expect((await gradeRows(table, inverted, policy)).status).toBe("incorrect");
    const tied = { ...table, rows: rounded };
    expect((await gradeRows(tied, rounded, policy)).status).toBe("incorrect");
    expect((await gradeRows(tied, rounded.toReversed(), policy)).status).toBe(
      "correct",
    );
  },
);

it("chooses distinct representatives by rank independently of storage order", async () => {
  for (const table of [names(["a", "B", "A"]), names(["A", "B", "a"])]) {
    const policy = { duplicateRows: "distinct", topK: top };
    expect((await gradeRows(table, ["A"], policy)).status).toBe("correct");
    expect((await gradeRows(table, ["B"], policy)).status).toBe("incorrect");
    expect(
      (
        await gradeRows(table, ["A", "B"], {
          duplicateRows: "distinct",
          sortOrder: [byName],
        })
      ).status,
    ).toBe("correct");
  }
});

it("matches rounded and exact numeric columns without tolerance search", async () => {
  const rows = Array.from({ length: 800 }, (_, id) => ({
    id,
    score: id + ".345",
  }));
  const table = {
    type: "table",
    columns: [
      { name: "id", type: "integer" },
      { name: "score", type: "decimal" },
    ],
    rows,
  };
  const rounded = rows
    .toReversed()
    .map(({ id }) => ({ id, score: id + ".35" }));
  const policy = {
    columnRules: { id: { absoluteTolerance: 0 }, score: { decimalPlaces: 2 } },
  };
  expect((await gradeRows(table, rounded, policy)).status).toBe("correct");
  expect(
    (await gradeRows(table, rounded.with(-1, rounded[0]!), policy)).status,
  ).toBe("incorrect");
  const tolerant = { columnRules: { score: { absoluteTolerance: 0.01 } } };
  expect((await gradeRows(table, rounded, tolerant)).status).toBe("correct");
  const amounts = names(
    rows.map((row) => row.score),
    "decimal",
  );
  const amountsOnly = rounded.map((row) => row.score);
  expect(
    (await gradeRows(amounts, amountsOnly, { decimalPlaces: 2 })).status,
  ).toBe("correct");
  expect(
    (
      await gradeRows(amounts, amountsOnly.with(-1, "0.34"), {
        decimalPlaces: 2,
      })
    ).status,
  ).toBe("incorrect");
});

it("leaves order_by on generic objects intact while validating actual ordering rules", async () => {
  const record = { order_by: "customer", direction: "asc" };
  expect((await grade(record, record, settings({}))).status).toBe("correct");
  expect(() =>
    validateReference(record, settings({ orderBy: ["customer"] })),
  ).toThrow(/ordering/i);
  expect(() =>
    validateReference({ ...names([]), order_by: "name" }, settings({})),
  ).toThrow(/ordering/i);
});

it("accepts temporal column representations only with compatible declarations", async () => {
  const table = names(["2024-02-29"], "date");
  const policy = {
    columnRules: { name: { dateComparison: "calendar_date" } },
    columnAliases: { name: ["posted"] },
  };
  const rows = [{ posted: "2024-02-29T09:00:00Z" }];
  expect((await gradeRows(table, rows, policy)).status).toBe("correct");
  for (const type of [
    "string",
    "datetime",
    "date",
    "integer",
    "unknown",
    undefined,
  ]) {
    const column = { name: "posted", ...(type ? { type } : {}) };
    const answer = { type: "table", columns: [column], rows };
    expect((await gradeRows(table, answer, policy)).status).toBe(
      type && ["string", "datetime", "date"].includes(type)
        ? "correct"
        : "incorrect",
    );
  }
});

it("compares UTC instants across extended years without losing nanoseconds", async () => {
  const early = "9999-12-31T23:59:59Z",
    later = "9999-12-31T23:59:59-01:00",
    last = "9999-12-31T23:59:59.000000001-01:00";
  const table = names([last, early, later], "datetime");
  expect(
    (await gradeRows(table, [early, later, last], { sortOrder: [byName] }))
      .status,
  ).toBe("correct");
  expect(
    (
      await gradeRows(table, [last, later, early], {
        sortOrder: [byName],
        columnRules: { name: { dateComparison: "calendar_date" } },
      })
    ).status,
  ).toBe("correct");
});

it("uses Unicode code points when no language collation is configured", async () => {
  const table = names(["\u{10000}", "\ue000"]);
  expect((await gradeRows(table, ["\ue000"], { topK: top })).status).toBe(
    "correct",
  );
  expect((await gradeRows(table, ["\u{10000}"], { topK: top })).status).toBe(
    "incorrect",
  );
});

it("explains distinct row comparisons separately from duplicate-preserving grades", async () => {
  const table = names(["A", "A", "B"]);
  const policy = { duplicateRows: "distinct" };
  for (const [answer, status] of [
    [["B", "A"], "correct"],
    [["C", "A"], "incorrect"],
  ] as const)
    expect(await gradeRows(table, [...answer], policy)).toMatchObject({
      status,
      explanation: expect.stringMatching(/distinct rows/i),
    });
  expect((await gradeRows(table, ["B", "A"], {})).status).toBe("incorrect");
  expect(await gradeRows(table, ["B", "A", "A"], {})).toMatchObject({
    status: "correct",
    explanation: expect.stringContaining("preserving duplicate rows"),
  });
});
