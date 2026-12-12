import { expect, it } from "vitest";
import { evaluatorSettingsSchema, type Json } from "../contracts.js";
import { deriveAnswerFormat } from "../contracts/answer-format.js";
import { grade } from "./scoring.js";

const orderBy = [{ column: "score", direction: "desc" }];
const topK = (count: number) => ({ count, orderBy, referenceComplete: true });
const settings = (value: unknown) => evaluatorSettingsSchema.parse(value);
const table = (rows: Json[], type = "decimal") => ({
  type: "table",
  columns: [
    { name: "id", type: "string" },
    { name: "score", type },
  ],
  rows,
});

it.each([{ sortOrder: orderBy }, { topK: topK(2) }])(
  "keeps exact rank positions when %j permits rounded score values",
  async (ordering) => {
    const policy = settings({ ...ordering, decimalPlaces: 2 });
    const reference = table([
      { id: "B", score: 12.341 },
      { id: "A", score: 12.344 },
    ]);
    const rounded = [
      { id: "A", score: 12.34 },
      { id: "B", score: 12.34 },
    ];
    expect((await grade(reference, rounded, policy)).status).toBe("correct");
    expect((await grade(reference, rounded.toReversed(), policy)).status).toBe(
      "incorrect",
    );
    expect(
      (
        await grade(
          reference,
          [
            { id: "A", score: 12.341 },
            { id: "B", score: 12.344 },
          ],
          policy,
        )
      ).status,
    ).toBe("incorrect");
  },
);

it("applies text and calendar rules to ordered ties", async () => {
  const ordered = (type: string, scores: string[]) => ({
    ...table(
      scores.map((score, index) => ({ id: String(index), score })),
      type,
    ),
    ordered: true,
    order_by: ["score"],
  });
  const text = ordered("string", ["A", "a"]);
  const dates = ordered("datetime", [
    "2025-01-01T00:00:00Z",
    "2025-01-01T01:00:00Z",
  ]);
  const sensitive = settings({
    columnRules: { score: { caseSensitive: true } },
  });
  const calendar = settings({
    columnRules: { score: { dateComparison: "calendar_date" } },
  });
  expect((await grade(text, text.rows.toReversed(), sensitive)).status).toBe(
    "incorrect",
  );
  expect((await grade(dates, dates.rows.toReversed(), calendar)).status).toBe(
    "correct",
  );
});

it("matches a small cutoff subset of a large tie while preserving duplicate counts", async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => ({
    id: String(i),
    score: 1,
  }));
  const policy = settings({ topK: topK(2) });
  const reference = table(rows);
  const last = rows.at(-1)!;
  expect((await grade(reference, [last, rows[0]!], policy)).status).toBe(
    "correct",
  );
  expect((await grade(reference, [last, last], policy)).status).toBe(
    "incorrect",
  );
});

it("assigns overlapping tolerances within a partial cutoff without reusing a candidate", async () => {
  const expected = {
    type: "table",
    columns: [...table([]).columns, { name: "amount", type: "decimal" }],
    rows: [0, 0.15, 3].map((amount) => ({ id: "A", score: 1, amount })),
  };
  const policy = settings({ topK: topK(2), absoluteTolerance: 0.1 });
  const submit = (values: number[]) =>
    grade(
      expected,
      values.map((amount) => ({ id: "A", score: 1, amount })),
      policy,
    );
  expect((await submit([0.1, 0])).status).toBe("correct");
  expect((await submit([0, 0])).status).toBe("incorrect");
});

const rows = Array.from({ length: 800 }, (_, i) => ({
  id: String(i),
  score: 800 - i,
}));
it("grades a large complete ranking", async () => {
  expect(
    (await grade(table(rows), rows, settings({ topK: topK(800) }))).status,
  ).toBe("correct");
});
it("isolates tolerance comparisons by text ID", async () => {
  const reference = table(rows);
  const policy = settings({ absoluteTolerance: 0.1 });
  expect(
    (await grade(reference, rows.with(-1, { id: "X", score: 1 }), policy))
      .status,
  ).toBe("incorrect");
  expect(
    (
      await grade(
        reference,
        rows.toReversed().map((row) => ({ ...row, score: row.score + 0.01 })),
        policy,
      )
    ).status,
  ).toBe("correct");
});

it("reports an invalid submitted instant as incorrect before taking distinct rows", async () => {
  const expected = table(
    [{ id: "A", score: "2025-01-01T00:00:00Z" }],
    "string",
  );
  const invalid = [{ id: "A", score: "bad date" }];
  const policy = settings({
    duplicateRows: "distinct",
    columnRules: { score: { dateComparison: "instant" } },
  });
  for (const format of [undefined, deriveAnswerFormat(expected)])
    expect(await grade(expected, invalid, policy, format)).toMatchObject({
      status: "incorrect",
      details: { row: 0, column: "score" },
    });
  expect((await grade(table(invalid, "string"), invalid, policy)).status).toBe(
    "error",
  );
});

it.each([1, "1.0", "10e-1"])(
  "grades a partial tie with score %j at the absolute tolerance boundary in either pool order",
  async (score) => {
    const pool = Array.from({ length: 3000 }, (_, amount) => ({
      score: amount === 0 ? score : 1,
      amount,
    }));
    const policy = settings({ topK: topK(100) });
    const submitted = pool.slice(-100);
    for (const candidates of [pool, pool.toReversed()]) {
      const reference = {
        type: "table",
        columns: [
          { name: "score", type: "decimal" },
          { name: "amount", type: "decimal" },
        ],
        rows: candidates,
      };
      const compare = (amount: number) =>
        grade(reference, submitted.with(-1, { score: 1, amount }), policy);
      expect((await compare(2999.000001)).status).toBe("correct");
      expect((await compare(2999.000002)).status).toBe("incorrect");
      expect((await compare(2998.000001)).status).toBe("incorrect");
    }
  },
);

it.each([
  ["cutoff", 600, 1],
  ["unordered", 601, "1.0"],
  ["nullable", 601, null],
] as const)(
  "grades a constant %s group independently of declaration order",
  async (_, count, firstScore) => {
    const rows = Array.from({ length: 601 }, (_, i) => ({
      score: i === 0 || firstScore === null ? firstScore : 1,
      amount: 3,
    }));
    const submitted = Array.from({ length: count }, () => ({
      score: firstScore === null ? null : 1,
      amount: 3.000001,
    }));
    const policy = settings({
      ...(count < rows.length
        ? { topK: topK(count), tableOrder: "ordered" }
        : {}),
      columnRules: { score: { relativeTolerance: 0.1 } },
    });
    for (const names of [
      ["score", "amount"],
      ["amount", "score"],
    ]) {
      const reference = {
        type: "table",
        columns: names.map((name) => ({
          name,
          type: "decimal",
          nullable: name === "score",
        })),
        rows,
      };
      const compare = (answer: Json) =>
        grade(reference, answer, policy, deriveAnswerFormat(reference));
      expect((await compare(submitted)).status).toBe("correct");
      expect(
        (
          await compare(
            submitted.with(-1, { ...submitted[0]!, amount: 3.000002 }),
          )
        ).status,
      ).toBe("incorrect");
      expect(
        (await compare(submitted.with(-1, { score: 0.89, amount: 3.000001 })))
          .status,
      ).toBe("incorrect");
      expect((await compare(submitted.slice(1))).status).toBe("incorrect");
    }
  },
);
