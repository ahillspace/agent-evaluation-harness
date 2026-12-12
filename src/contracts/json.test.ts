import { expect, it } from "vitest";
import { fitsJsonDepth, jsonSchema, sqliteJsonDepth } from "./json.js";
import { validateSubmittedAnswer } from "./answer-format.js";

it("keeps own row keys visible for strict table submission checks", () => {
  const raw = JSON.parse('[{"n":3,"__proto__":{"extra":1}}]');
  const rows = jsonSchema.parse(raw);
  expect(
    validateSubmittedAnswer(
      {
        type: "table",
        columns: [{ name: "n", type: "integer", nullable: false }],
      },
      rows,
    ).ok,
  ).toBe(false);
  raw[0].n = 4;
  expect(rows).toStrictEqual(JSON.parse('[{"n":3,"__proto__":{"extra":1}}]'));
});

it("rejects invalid values nested in JSON without coercing or dropping them", () => {
  for (const invalid of [NaN, Infinity, undefined, 1n, new Date(), new Map()]) {
    expect(jsonSchema.safeParse({ values: [invalid] }).success).toBe(false);
  }
});

it("counts containers along the deepest JSON path, including empty leaves", () => {
  expect(fitsJsonDepth(null, 0)).toBe(true);
  expect(fitsJsonDepth([{ x: [] }, {}], 2)).toBe(false);
  expect(fitsJsonDepth([{ x: [] }, {}], 3)).toBe(true);
  const boundary = JSON.parse("[".repeat(1000) + "]".repeat(1000));
  expect(fitsJsonDepth(boundary, sqliteJsonDepth)).toBe(true);
  expect(fitsJsonDepth({ boundary }, sqliteJsonDepth)).toBe(false);
});
