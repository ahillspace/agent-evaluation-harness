import { expect, it } from "vitest";
import { evaluatorSettingsSchema, type Json } from "../contracts.js";
import { deriveAnswerFormat } from "../contracts/answer-format.js";
import { grade } from "./scoring.js";

const settings = (policy: unknown = {}) =>
  evaluatorSettingsSchema.parse(policy);

it("rejects lossy JSON decoding without losing exact quoted decimals", async () => {
  const expected = { type: "numeric", value: 19.95 };
  const format = deriveAnswerFormat(expected);
  const exact = settings({ absoluteTolerance: 0 });
  const decimal = "19.950000000000001";
  expect(
    (await grade(expected, decimal, { ...exact, mode: "json" }, format)).status,
  ).toBe("incorrect");
  expect(
    (await grade(expected, '[{"total":19.950000000000001}]', exact, format))
      .status,
  ).toBe("incorrect");
  expect(
    (await grade({ ...expected, value: decimal }, decimal, exact, format))
      .status,
  ).toBe("correct");
  expect(
    (await grade(expected, '[{"total":1995e-2}]', exact, format)).status,
  ).toBe("correct");
  expect(
    (await grade([null], "[1e400]", settings({ arrayOrderMatters: false })))
      .status,
  ).toBe("incorrect");
});

it("keeps ambiguous JSON as literal text instead of selecting the last duplicate", async () => {
  const row = '{"count":2,"\\u0063ount":1}';
  const cell = "[" + row + "]";
  const typed = { type: "string", value: "other", aliases: [cell] };
  const table = {
    type: "table",
    columns: [{ name: "count", type: "integer" }],
    rows: [{ count: 1 }],
  };
  const status = async (expected: Json, answer: string) =>
    (await grade(expected, answer, settings(), deriveAnswerFormat(expected)))
      .status;
  expect(await status({ count: 1 }, row)).toBe("incorrect");
  expect(await status({ type: "numeric", value: 1 }, cell)).toBe("incorrect");
  expect(await status(table, cell)).toBe("incorrect");
  expect(await status(typed, cell)).toBe("correct");
  expect(
    await status([{ count: 2 }, { count: 1 }], '[{"count":2},{"count":1}]'),
  ).toBe("correct");
});

it("grades literal text even when optional JSON decoding exceeds the parser stack", async () => {
  const literal = "[".repeat(4096) + '{"a":1}' + "]".repeat(4096);
  const reference = { type: "string", value: "ordinary" };
  const format = deriveAnswerFormat(reference);
  const matching = { ...reference, aliases: [literal] };
  const policy = settings();
  expect([
    (await grade(matching, literal, policy, format)).status,
    (await grade(reference, literal, policy, format)).status,
    (await grade([1], literal, policy)).status,
  ]).toEqual(["correct", "incorrect", "incorrect"]);
});

it("keeps null distinct from text after public format validation", async () => {
  const reference = { type: "string", value: "null" };
  const format = deriveAnswerFormat(reference);
  const strict = settings({ mode: "text", representationPolicy: "strict" });
  expect((await grade("NULL", null, settings(), format)).status).toBe(
    "incorrect",
  );
  expect((await grade(reference, null, strict, format)).status).toBe(
    "incorrect",
  );
  expect((await grade(null, "Null", strict)).status).toBe("incorrect");
  expect((await grade(null, null, strict)).status).toBe("correct");
  expect((await grade("42", 42, strict)).status).toBe("correct");
});

it("resolves unordered numeric lists by value even when one item is wrong", async () => {
  const format = { type: "list", itemType: "integer", nullable: true } as const;
  const policy = settings({ arrayOrderMatters: false });
  const ids = [null, 0, ...Array.from({ length: 1420 }, (_, i) => i)];
  const wrong = ids.with(-1, 3333);
  for (const expected of [ids, ids.toReversed()])
    expect((await grade(expected, wrong, policy, format)).status).toBe(
      "incorrect",
    );
  expect((await grade(ids, ids.toReversed(), policy, format)).status).toBe(
    "correct",
  );
  // Overlapping relative tolerances may require crossing sorted pairs.
  expect(
    (await grade([1, 2], [-2, 0], { ...policy, relativeTolerance: 2 }, format))
      .status,
  ).toBe("correct");
});

it("prefers matching literal text or aliases over one-cell decoding", async () => {
  const value = '[{"city":"NY"}]';
  const alias = '[{"sales":150}]';
  const typed = { type: "string", value, aliases: [alias] };
  const format = deriveAnswerFormat(typed);
  const status = async (expected: Json, answer: string, policy = settings()) =>
    (await grade(expected, answer, policy, format)).status;
  expect(await status(typed, alias)).toBe("correct");
  expect(await status(typed, value.toLowerCase())).toBe("correct");
  expect(await status(value, value.toLowerCase())).toBe("correct");
  expect(
    await status(typed, value.toLowerCase(), settings({ mode: "text" })),
  ).toBe("correct");
  expect(
    await status(typed, value.toLowerCase(), settings({ caseSensitive: true })),
  ).toBe("incorrect");
  expect(
    await status(typed, value.toLowerCase(), settings({ mode: "exact" })),
  ).toBe("incorrect");
  expect(await status({ type: "string", value: "NY" }, value)).toBe("correct");
});

const custom = (expression: string) =>
  grade(
    1,
    1,
    settings({
      mode: "custom",
      code: "return {verdict:true,details:" + expression + "};",
    }),
  );
it.each(["Date.now()", "Date()", "new Date()", "Math.random()"])(
  "reports %s as unavailable in deterministic custom code",
  async (expression) => {
    expect(await custom(expression)).toMatchObject({
      status: "error",
      explanation: expect.stringMatching(/deterministic/i),
    });
  },
);

it.each([
  "new Date('2024-06-01T00:00:00Z').getHours()",
  "new Date(0).setFullYear(2024)",
  "new Date(0).getTimezoneOffset()",
  "new Date(0).toString()",
  "new Date(0).toLocaleDateString()",
  "new Date(2024, 0, 1)",
  "new Date('2024-06-01T00:00:00')",
  "Date.parse('2024-06-01T00:00:00')",
])("rejects the host time zone in %s", async (expression) => {
  expect(await custom(expression)).toMatchObject({
    status: "error",
    explanation: expect.stringMatching(/UTC/),
  });
});

it("supports UTC methods, date-only strings and explicit offsets", async () => {
  expect(
    await custom(
      "[new Date('2024-06-01').getUTCHours(), new Date('2024-06-01T00:00:00+02:00').getUTCHours(),new Date(Date.UTC(2024,0,1)).getUTCFullYear()]",
    ),
  ).toMatchObject({ status: "correct", details: [0, 22, 2024] });
});

it("allows custom evaluators to handle provided dates", async () => {
  expect(
    await custom("new Date(Date.parse('2024-01-01T00:00:00Z')).toISOString()"),
  ).toMatchObject({ status: "correct", details: "2024-01-01T00:00:00.000Z" });
});

it("round trips explicit GMT dates in custom evaluators", async () => {
  expect(await custom("Date.parse(new Date(0).toUTCString())")).toMatchObject({
    status: "correct",
    details: 0,
  });
});

it.each([
  "01-Jan-2024",
  "06-01-2024",
  "2024-06-01 12:00:00-0400",
  "June 01 2024 14:48:00-0400",
])(
  "rejects legacy date syntax even when %s ends like an offset",
  async (text) => {
    const input = JSON.stringify(text);
    for (const expression of [
      `Date.parse(${input})`,
      `new Date(${input}).getTime()`,
    ])
      expect(await custom(expression)).toMatchObject({
        status: "error",
        explanation: expect.stringMatching(/UTC/),
      });
  },
);

it("preserves ISO dates, explicit instants and UTC string round trips", async () => {
  const dates = [
    "2024-06-01",
    "2024-06-01T12:00:00-0400",
    "2024-06-01T12:00:00-04:00",
    "2024-06-01T12:00Z",
    "2024-06-01T12:00:00.123Z",
    "+010000-02-03",
  ];
  const times = dates.map((text) => Date.parse(text));
  expect(
    await custom(
      `${JSON.stringify(dates)}.map(s=>[Date.parse(s),new Date(s).getTime()])`,
    ),
  ).toMatchObject({
    status: "correct",
    details: times.map((time) => [time, time]),
  });
  expect(
    await custom(
      "[-62195904000000, 1717200000000, 253405152000000].map(t=>Date.parse(new Date(t).toUTCString()))",
    ),
  ).toMatchObject({
    status: "correct",
    details: [-62195904000000, 1717200000000, 253405152000000],
  });
});

it("keeps invalid ISO fields from falling back to host-local dates", async () => {
  const invalid = [
    "0000-00-00",
    "2024-00",
    "2024-00-00",
    "2024-00-01",
    "2024-01-00",
    "+002024-00-01",
    "-000001-01-00",
    "-000000-01-01",
    "+123456-13-01",
    "2023-02-29",
    "2024-04-31",
    "2024-00-01T12:30:00Z",
    "2024-01-01T24:01Z",
    "2024-01-01T00:00:00+24:00",
    "-271821-04-19T23:59:59.999Z",
    "+275760-09-13T01:00:00.001+01:00",
  ];
  expect(
    await custom(`${JSON.stringify(invalid)}.filter(s =>
    !Number.isNaN(Date.parse(s)) || !Number.isNaN(new Date(s).getTime()))`),
  ).toMatchObject({ status: "correct", details: [] });
});

it("preserves early years, leap dates, offsets across midnight and numeric epochs", async () => {
  const dates = [
    "0000-02-29",
    "0099-12-31T23:59:00-01:00",
    "2024",
    "2024-06",
    "2024-02-29T24:00Z",
    "2024-03-01T00:30:00.12345+0145",
    "-271821-04-20",
    "-271821-04-20T00:00:00Z",
    "-271821-04-19T23:00:00-01:00",
    "-271821-04-19T23:00:00.001-01:00",
    "-271821-04-19T24:00Z",
    "+275760-09-13T01:00:00+01:00",
    "+275760-09-13",
  ];
  expect(
    await custom(
      `${JSON.stringify(dates)}.map(s=>[Date.parse(s),new Date(s).getTime()])`,
    ),
  ).toMatchObject({
    status: "correct",
    details: dates.map((s) => [Date.parse(s), Date.parse(s)]),
  });
  expect(
    await custom("[-1,0,1704067200000].map(t=>new Date(t).getTime())"),
  ).toMatchObject({ status: "correct", details: [-1, 0, 1704067200000] });
});
