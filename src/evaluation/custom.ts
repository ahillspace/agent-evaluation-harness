import { getQuickJS } from "quickjs-emscripten";
import type { Json, Verdict } from "../contracts.js";
import { errorMessage } from "../domain/errors.js";
import { canonical } from "../domain/identity.js";

// Install inside each QuickJS context. Date() always reads the clock, while
// the constructor can also parse dates from the frozen inputs.
const deterministicGlobals = `{
  const unavailable = () => {
    throw new Error("Deterministic evaluators cannot read the current time or use Math.random().");
  };
  Math.random = unavailable;
  Date.now = unavailable;
  const localTime = () => {
    throw new Error("Deterministic evaluators require UTC methods, ISO dates, ISO times with explicit offsets, or toUTCString() dates.");
  };
  // QuickJS can parse legacy strings in local time even with a trailing offset.
  // Check the complete shape before handing calendar validation to the parser.
  const iso = /^(?:[0-9]{4}|[+-][0-9]{6})(?:-[0-9]{2}){0,2}(?:T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:[.][0-9]+)?)?(?:Z|[+-][0-9]{2}:?[0-9]{2}))?$/;
  const utc = /^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} -?[0-9]{4,6} [0-9]{2}:[0-9]{2}:[0-9]{2} (?:GMT|UTC)$/;
  const parse = Date.parse;
  const parseDate = (value) => {
    const text = String(value);
    if (!iso.test(text) && !utc.test(text)) localTime();
    return parse(text);
  };
  Date.parse = parseDate;
  for (const name of Object.getOwnPropertyNames(Date.prototype)) {
    if (!name.includes("UTC") && ![
      "constructor", "valueOf", "getTime", "setTime", "toISOString", "toJSON", "toGMTString"
    ].includes(name)) Date.prototype[name] = localTime;
  }
  globalThis.Date = new Proxy(Date, {
    apply: unavailable,
    construct(target, args, newTarget) {
      if (!args.length) unavailable();
      if (args.length > 1) localTime();
      const value = args[0];
      if (typeof value === "string") args[0] = parseDate(value);
      else if (value !== null && (typeof value === "object" || typeof value === "function"))
        args[0] = target.prototype.getTime.call(value);
      return Reflect.construct(target, args, newTarget);
    }
  });
  Date.prototype.constructor = Date;
}`;

// An absent input compiles the same strict function without executing it.
function evaluateCode(code: string): Promise<undefined>;
function evaluateCode(code: string, serialized: string): Promise<string>;
async function evaluateCode(code: string, serialized?: string) {
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  const deadline = Date.now() + 100;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const context = runtime.newContext();
  try {
    // Serialize thrown data in QuickJS so getters and toJSON hooks run under
    // the same memory and time limits as the evaluator itself.
    const result = context.evalCode(
      `${deterministicGlobals}
      try {
        JSON.stringify((function(input) { "use strict"; ${code}\n})(JSON.parse(${JSON.stringify(serialized ?? "{}")})))
      } catch (error) {
        if (error === null || typeof error !== "object" || error instanceof Error) throw error;
        throw JSON.stringify(error);
      }`,
      "evaluator.js",
      { compileOnly: serialized === undefined },
    );
    if (!result.error && serialized === undefined) {
      result.value.dispose();
      return;
    }
    const handle = result.error ?? result.value;
    const output = handle.consume((value) => context.getString(value));
    if (Buffer.byteLength(output) > 64_000)
      throw new Error("Evaluator output exceeds the 64 KB limit.");
    if (result.error) throw new Error(output);
    return output;
  } finally {
    context.dispose();
    runtime.dispose();
  }
}

export async function validateCustomSyntax(code: string): Promise<void> {
  await evaluateCode(code);
}

export async function gradeCustom(
  expected: Json,
  answer: Json,
  code: string,
): Promise<Verdict> {
  const serialized = canonical({ expected, answer });
  if (Buffer.byteLength(serialized) > 2_000_000)
    return {
      status: "error",
      explanation: "Evaluator input exceeds the 2 MB limit.",
    };
  try {
    const output = await evaluateCode(code, serialized);
    const parsed = JSON.parse(output) as {
      verdict?: unknown;
      explanation?: unknown;
      details?: Json;
    };
    if (typeof parsed.verdict !== "boolean")
      throw new Error(
        "Custom evaluator must return { verdict: boolean, explanation?: string }.",
      );
    if (
      parsed.explanation !== undefined &&
      typeof parsed.explanation !== "string"
    )
      throw new Error("Evaluator explanation must be a string.");
    return {
      status: parsed.verdict ? "correct" : "incorrect",
      explanation:
        (parsed.explanation as string | undefined) ??
        "Custom evaluator verdict.",
      ...(parsed.details === undefined ? {} : { details: parsed.details }),
    };
  } catch (error) {
    return { status: "error", explanation: errorMessage(error) };
  }
}
