import { describe, expect, it } from "vitest";
import { evaluatorSettingsSchema, judgeVerdictSchema } from "../contracts.js";
import {
  deriveAnswerFormat,
  validateSubmittedAnswer,
} from "./answer-format.js";

describe("explicit evaluation contracts", () => {
  it("accepts scoped comparison policies and calibration examples", () => {
    const settings = evaluatorSettingsSchema.parse({
      unwrapSingleton: true,
      answerPath: "/result/items",
      columnRules: {
        amount: { decimalPlaces: 2 },
        hired: { dateComparison: "calendar_date" },
      },
      calibrationExamples: [
        {
          id: "positive",
          questionId: "names",
          answer: ["Acme"],
          expectedStatus: "correct",
        },
      ],
    });
    expect(settings.columnRules?.amount?.decimalPlaces).toBe(2);
    expect(settings.calibrationExamples).toHaveLength(1);
  });
  it("rejects unexplained exclusions and unsafe ranking declarations", () => {
    expect(
      evaluatorSettingsSchema.safeParse({
        referenceDisposition: "needs_review",
      }).success,
    ).toBe(false);
    expect(
      evaluatorSettingsSchema.safeParse({
        topK: {
          count: 10,
          orderBy: [{ column: "score", direction: "desc" }],
          referenceComplete: false,
        },
      }).success,
    ).toBe(false);
    expect(
      evaluatorSettingsSchema.safeParse({ decimalPlaces: -1 }).success,
    ).toBe(false);
  });
  it("publishes scalar structure without reference values", () => {
    const format = deriveAnswerFormat({
      type: "string",
      value: "private reference",
    });
    expect(format).toEqual({
      type: "scalar",
      valueType: "string",
      nullable: true,
    });
    expect(JSON.stringify(format)).not.toContain("private reference");
    expect(validateSubmittedAnswer(format!, "other value").ok).toBe(true);
    expect(validateSubmittedAnswer(format!, ["other value"]).ok).toBe(false);
  });
  it("does not disclose empty or null outcomes in derived formats", () => {
    const format = deriveAnswerFormat({ type: "empty_table" });
    expect(format).toEqual({ type: "list", itemType: "json", nullable: true });
    expect(validateSubmittedAnswer(format!, [{ name: "nonempty" }]).ok).toBe(
      true,
    );
    expect(validateSubmittedAnswer(format!, "").ok).toBe(false);
    expect(deriveAnswerFormat({ type: "null_scalar" })).toBeUndefined();
  });
  it("preserves an independent judge's explicit abstention", () => {
    expect(
      judgeVerdictSchema.parse({
        verdict: null,
        explanation: "Reference conflicts with the evidence.",
      }).verdict,
    ).toBeNull();
  });
});

it("validates every own evaluator map key, including __proto__", () => {
  const name = "__proto__";
  const aliases = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [
      "column" + index,
      ["alias" + index],
    ]),
  );
  const names = { [name]: ["a"], [":" + name]: ["b"], constructor: ["c"] };
  const parsed = evaluatorSettingsSchema.parse({ columnAliases: names });
  expect(Object.entries(parsed.columnAliases)).toEqual(Object.entries(names));
  expect(Object.getPrototypeOf(parsed.columnAliases)).toBe(Object.prototype);
  for (const settings of [
    { columnAliases: { ...aliases, [name]: ["alias"] } },
    { columnAliases: { [name]: ["a"], other: ["a"] } },
    { columnRules: { [name]: { decimalPlaces: -1 } } },
    { columnRules: { ["x".repeat(201)]: { decimalPlaces: 1 } } },
    { questionOverrides: { [name]: { referenceDisposition: "needs_review" } } },
    { questionOverrides: { [name]: { mode: "custom" } } },
  ])
    expect(evaluatorSettingsSchema.safeParse(settings).success).toBe(false);
});
