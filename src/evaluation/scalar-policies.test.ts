import { expect, it } from "vitest";
import { evaluatorSettingsSchema, type Json } from "../contracts.js";
import { deriveAnswerFormat } from "../contracts/answer-format.js";
import { grade } from "./scoring.js";

const settings = (policy: unknown = {}) =>
  evaluatorSettingsSchema.parse(policy);
const numeric = { type: "numeric", value: 42 };
const rows = [{ total: 42 }];
const table = {
  type: "table",
  columns: [{ name: "total", type: "integer" }],
  rows,
};

it.each(["exact", "json", "text", "numeric"])(
  "compares typed references in %s mode against their public values",
  async (mode) => {
    const cases: [Json, Json][] = [[numeric, 42]];
    if (mode !== "numeric")
      cases.push(
        [{ type: "string", value: "A" }, "A"],
        [table, rows],
        [{ type: "empty_table" }, []],
      );
    for (const [expected, answer] of cases)
      expect(
        (
          await grade(
            expected,
            answer,
            settings({ mode }),
            deriveAnswerFormat(expected),
          )
        ).status,
      ).toBe("correct");
  },
);

it("selects a scalar representation once after extraction, including one-cell rows", async () => {
  for (const expected of [numeric, 42]) {
    const status = async (answer: Json, unwrapSingleton = false) =>
      (
        await grade(
          expected,
          { result: answer },
          settings({ answerPath: "/result", unwrapSingleton }),
          deriveAnswerFormat(numeric),
        )
      ).status;
    expect(await status([42])).toBe("incorrect");
    expect(await status([42], true)).toBe("correct");
    expect(await status([[42]], true)).toBe("incorrect");
    expect(await status([42, 43], true)).toBe("incorrect");
    for (const answer of [rows, table, JSON.stringify(rows)]) {
      expect(await status(answer)).toBe("correct");
      expect(await status(answer, true)).toBe("correct");
    }
  }
});

it("rejects contradictory scalar envelopes and malformed table declarations", async () => {
  for (const answer of [
    { ...numeric, rows: [{ total: 0 }] },
    { ...numeric, value_type: "unknown" },
    { ...table, columns: [{ name: "other", type: "integer" }] },
    { ...table, columns: [{ name: "total", type: "string" }] },
  ])
    expect(
      (await grade(numeric, answer, settings(), deriveAnswerFormat(numeric)))
        .status,
    ).toBe("incorrect");
  expect(
    (
      await grade(
        { type: "string", value: "A" },
        { type: "string", value: "A", answer: "B" },
        settings(),
      )
    ).status,
  ).toBe("incorrect");
  expect(
    (await grade(numeric, { ...numeric, value_type: "integer" }, settings()))
      .status,
  ).toBe("correct");
});

it("requires explicit extraction to discard extra collections or conflicting answers", async () => {
  for (const wrapper of [table, { rows }]) {
    const format = deriveAnswerFormat(table);
    const extra = { ...wrapper, answer: "no results" };
    expect((await grade(table, wrapper, settings(), format)).status).toBe(
      "correct",
    );
    for (const answer of [extra, JSON.stringify(extra)])
      expect((await grade(table, answer, settings(), format)).status).toBe(
        "incorrect",
      );
    expect(
      (await grade(table, extra, settings({ answerPath: "/rows" }), format))
        .status,
    ).toBe("correct");
  }
});

it("enforces exact public syntax in strict mode after explicit singleton extraction", async () => {
  const format = {
    type: "scalar",
    valueType: "integer",
    nullable: false,
  } as const;
  const strict = settings({
    representationPolicy: "strict",
    unwrapSingleton: true,
  });
  expect(await grade(42, [" 42.0 "], strict, format)).toMatchObject({
    status: "incorrect",
    details: { reason: "public_format" },
  });
  expect((await grade(42, ["42"], strict, format)).status).toBe("correct");
  expect((await grade(42, " 42.0 ", settings(), format)).status).toBe(
    "correct",
  );
});

it("uses the declared numeric list encoding only under Auto, preserving precision, nulls and multiplicity", async () => {
  const format = { type: "list", itemType: "integer", nullable: true } as const;
  const expected = [1, null, 1, "9007199254740993"];
  const answer = ["1", null, 1, "9007199254740993"];
  for (const mode of ["exact", "json"])
    expect(
      (await grade(expected, answer, settings({ mode }), format)).status,
    ).toBe("incorrect");
  expect((await grade(expected, answer, settings(), format)).status).toBe(
    "correct",
  );
  expect(
    (await grade(expected, answer.toReversed(), settings(), format)).status,
  ).toBe("incorrect");
  const unordered = settings({ arrayOrderMatters: false });
  expect(
    (await grade(expected, answer.toReversed(), unordered, format)).status,
  ).toBe("correct");
  expect(
    (await grade(expected, ["1", 1, 1, "9007199254740993"], unordered, format))
      .status,
  ).toBe("incorrect");
  expect(
    (
      await grade(
        expected,
        ["1", null, 1, "9007199254740992"],
        unordered,
        format,
      )
    ).status,
  ).toBe("incorrect");
  expect(
    (
      await grade([1, 2], ["1.0000001", "2e0"], unordered, {
        ...format,
        itemType: "decimal",
      })
    ).status,
  ).toBe("correct");
  expect(
    (await grade([1], ["1"], settings(), { ...format, itemType: "json" }))
      .status,
  ).toBe("incorrect");
});

it("validates submitted ordering declarations after resolving column aliases", async () => {
  const format = deriveAnswerFormat(table);
  const policy = settings({ columnAliases: { total: ["sum"] } });
  const wrapper = {
    type: "table",
    columns: [{ name: "sum", type: "integer" }],
    rows: [{ sum: 42 }],
  };
  const status = async (order_by: Json) =>
    (await grade(table, { ...wrapper, order_by }, policy, format)).status;
  expect(await status(["sum"])).toBe("correct");
  expect(await status(["total"])).toBe("correct");
  for (const keys of [
    [],
    ["missing"],
    ["total", "total"],
    ["sum", "total"],
    ["sum", 1],
  ])
    expect(await status(keys)).toBe("incorrect");
  expect(
    (
      await grade(
        table,
        { ...wrapper, order_by: ["missing"] },
        { ...policy, answerPath: "/rows" },
        format,
      )
    ).status,
  ).toBe("correct");
});
it("applies the public shape to the full collection before grading a selected item", async () => {
  const policy = settings({
    mode: "custom",
    code: "return {verdict:input.answer === 42};",
    unwrapSingleton: true,
  });
  const format = {
    type: "list",
    itemType: "integer",
    nullable: false,
  } as const;
  expect((await grade([42], [42], policy, format)).status).toBe("correct");
  expect((await grade([42], ["bad"], policy, format)).details).toMatchObject({
    reason: "public_format",
  });
});
