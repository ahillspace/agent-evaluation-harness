import { expect, it } from "vitest";
import { evaluatorSettingsSchema, type Json } from "../contracts.js";
import { grade } from "./scoring.js";

const unordered = evaluatorSettingsSchema.parse({
  mode: "json",
  arrayOrderMatters: false,
});
it("compares nested JSON without re-escaping its canonical keys", async () => {
  // A bounded stringifier detects amplification without allocating a giant key in a regression.
  const stringify = JSON.stringify;
  let largest = 0;
  const nest = (leaf: Json) =>
    Array.from({ length: 8 }).reduce<Json>((value) => [{ "a,b": value }], leaf);
  const a = nest(["a,b", "c"]);
  const b = nest(["c", "a,b"]);
  const c = nest(["a", "b,c"]);
  try {
    JSON.stringify = ((value: Json) => {
      const encoded = stringify(value);
      largest = Math.max(largest, encoded?.length ?? 0);
      return encoded;
    }) as typeof JSON.stringify;
    expect((await grade(a, b, unordered)).status).toBe("correct");
    expect((await grade(a, c, unordered)).status).toBe("incorrect");
  } finally {
    JSON.stringify = stringify;
  }
  expect(largest).toBeLessThan(10000);
});

it("bounds nested unordered assignments across the entire comparison", async () => {
  const matrix = (value: number) =>
    Array.from({ length: 32 }, () => [value, ...Array(63).fill("x")]);
  expect((await grade(matrix(1), matrix(1), unordered)).status).toBe("correct");
  expect(await grade(matrix(1), matrix(1.0000001), unordered)).toMatchObject({
    status: "error",
    explanation: expect.stringMatching(/budget/),
  });
}, 30000);
const custom = (code: string, answer: Json = 42) =>
  grade(42, answer, evaluatorSettingsSchema.parse({ mode: "custom", code }));
it("enforces custom evaluator input and output limits in UTF-8 bytes even on failure", async () => {
  expect(
    await custom("return {verdict:true}", "漢".repeat(700000)),
  ).toMatchObject({
    status: "error",
    explanation: expect.stringContaining("2 MB"),
  });
  for (const code of [
    "return {verdict:true,explanation:'漢'.repeat(30000)}",
    "throw new Error('a'.repeat(100000))",
  ])
    expect(await custom(code)).toMatchObject({
      status: "error",
      explanation: "Evaluator output exceeds the 64 KB limit.",
    });
  expect((await custom("throw new Error('bad grade')")).explanation).toContain(
    "bad grade",
  );
});
it.each([false, 0, "", null])(
  "keeps custom details equal to %j",
  async (details) => {
    const result = await custom(
      "return {verdict:false,details:" + JSON.stringify(details) + "}",
    );
    expect(result).toMatchObject({ status: "incorrect", details });
  },
);

it("keeps structured QuickJS diagnostics and checks their serialized UTF-8 size", async () => {
  expect(await custom("throw {message:'bad value',row:3}")).toEqual({
    status: "error",
    explanation: JSON.stringify({ message: "bad value", row: 3 }),
  });
  for (const code of [
    "throw {message:'x'.repeat(65000)}",
    "throw {message:'漢'.repeat(30000)}",
  ])
    expect(await custom(code)).toEqual({
      status: "error",
      explanation: "Evaluator output exceeds the 64 KB limit.",
    });
  expect(
    (await custom("const circular={};circular.self=circular;throw circular"))
      .status,
  ).toBe("error");
});

it.each(["", "Error: "])(
  "preserves embedded zero bytes in %sdiagnostics and counts the full UTF-8 text",
  async (prefix) => {
    const diagnostic = (message: string) =>
      custom(
        "throw " +
          (prefix
            ? "new Error(" + JSON.stringify(message) + ")"
            : JSON.stringify(message)),
      );
    const message = "bad\0漢" + "x".repeat(64000 - prefix.length - 7);
    expect(await diagnostic(message)).toEqual({
      status: "error",
      explanation: prefix + message,
    });
    expect(await diagnostic(message + "x")).toEqual({
      status: "error",
      explanation: "Evaluator output exceeds the 64 KB limit.",
    });
  },
);

it.each([
  [
    String.raw`throw {toJSON(){throw new Error("bad\0value")}}`,
    "Error: bad\0value",
  ],
  [
    String.raw`throw {get message(){throw "oops\0"+"漢".repeat(30000)}}`,
    "Evaluator output exceeds the 64 KB limit.",
  ],
  [String.raw`throw {toJSON(){throw '"quoted" detail'}}`, '"quoted" detail'],
  [
    String.raw`throw Object.defineProperty(new Error(),"message",{get(){throw "bad\0getter"}})`,
    "bad\0getter",
  ],
  [
    "const bad={toJSON(){throw bad}}; throw bad",
    "The evaluator diagnostic could not be serialized.",
  ],
])(
  "retains secondary diagnostics under the evaluator byte limit for %s",
  async (code, explanation) => {
    expect(await custom(code)).toEqual({ status: "error", explanation });
  },
);
