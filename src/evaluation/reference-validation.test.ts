import { expect, it } from "vitest";
import { evaluatorSettingsSchema } from "../contracts.js";
import { grade } from "./scoring.js";
import { gradeTypedAnswer, validateReference } from "./typed-answers.js";

const settings = evaluatorSettingsSchema.parse({});
it("leaves business records to generic comparison even when fields resemble table policy", () => {
  const record = { type: "business-record", order_by: "name", value: 5 };
  expect(gradeTypedAnswer(record, record, settings)).toBeNull();
  const malformed = { ...record, type: "numeric" };
  expect(gradeTypedAnswer(malformed, 5, settings)?.status).toBe("error");
});

it("checks each reference cell once before rejecting an empty answer in both grading entry points", async () => {
  let reads = 0;
  const reference = {
    type: "table",
    columns: [{ name: "n", type: "integer" }],
    rows: [
      {
        get n() {
          reads++;
          return 1;
        },
      },
    ],
  };
  validateReference(reference, settings);
  expect(reads).toBe(1);
  for (const score of [grade, gradeTypedAnswer]) {
    reads = 0;
    expect((await score(reference, [], settings))?.status).toBe("incorrect");
    expect(reads).toBe(1);
    const malformed = { ...reference, rows: [{ n: "bad" }] };
    expect((await score(malformed, [], settings))?.status).toBe("error");
  }
});

it.each(["text", "custom"] as const)(
  "orders nested %s input keys without reordering lists or parsing string content",
  async (mode) => {
    const policy = evaluatorSettingsSchema.parse({
      mode,
      ...(mode === "custom"
        ? {
            code: "return {verdict:JSON.stringify(input.expected)===JSON.stringify(input.answer)};",
          }
        : {}),
    });
    const nested = [{ data: { z: 1, a: 2 } }, '{"z":1,"a":2}'];
    const equivalent = [{ data: { a: 2, z: 1 } }, '{"z":1,"a":2}'];
    expect((await grade(nested, equivalent, policy)).status).toBe("correct");
    expect((await grade(nested, equivalent.toReversed(), policy)).status).toBe(
      "incorrect",
    );
    expect(
      (await grade(nested, [equivalent[0]!, '{"a":2,"z":1}'], policy)).status,
    ).toBe("incorrect");
  },
);
it("retains reserved JSON object keys inside custom inputs", async () => {
  const answer = { ["__proto__"]: 42 };
  const policy = evaluatorSettingsSchema.parse({
    mode: "custom",
    code: "return {verdict:input.answer.__proto__ === 42 && input.expected.__proto__ === 42};",
  });
  expect((await grade(answer, answer, policy)).status).toBe("correct");
});
