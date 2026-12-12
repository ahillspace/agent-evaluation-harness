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
  // QuickJS retries malformed ISO strings as local dates. Build timestamps
  // from UTC fields instead, including for the output of toUTCString().
  const iso = /^([0-9]{4}|[+-][0-9]{6})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.]([0-9]+))?)?(?:Z|([+-])([0-9]{2}):?([0-9]{2})))?$/;
  const utc = /^[A-Z][a-z]{2}, ([0-9]{2}) ([A-Z][a-z]{2}) (-?[0-9]{4,6}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) (?:GMT|UTC)$/;
  const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const timestamp = (year, month, day, hour, minute, second, fraction = "", offset = 0) => {
    if (month < 1 || month > 12 || hour > 24 || minute > 59 || second > 59 ||
        (hour === 24 && (minute || second || /[1-9]/.test(fraction)))) return NaN;
    const date = new Date(0);
    // Gregorian dates repeat every 400 years. Normalize near year zero
    // so the Date range limit applies only after the offset and day rollover.
    const cycleYear = year % 400;
    date.setUTCFullYear(cycleYear, month - 1, day);
    if (date.getUTCDate() !== day) return NaN;
    date.setUTCHours(hour, minute - offset, second, +(fraction + "000").slice(0, 3));
    return date.setUTCFullYear(date.getUTCFullYear() + (year - cycleYear));
  };
  const parseDate = (value) => {
    const text = String(value);
    const fields = iso.exec(text);
    if (fields) {
      const [, year, month = 1, day = 1, hour = 0, minute = 0, second = 0,
        fraction, sign, zoneHour = 0, zoneMinute = 0] = fields;
      if (year === "-000000" || +zoneHour > 23 || +zoneMinute > 59) return NaN;
      const offset = (sign === "-" ? -1 : 1) * (zoneHour * 60 + +zoneMinute);
      return timestamp(+year, +month, +day, +hour, +minute, +second, fraction, offset);
    }
    const printed = utc.exec(text);
    if (!printed) localTime();
    const [, day, month, year, hour, minute, second] = printed;
    return timestamp(+year, months.indexOf(month) + 1, +day, +hour, +minute, +second);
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
      const encode = JSON.stringify, describe = String;
      try {
        encode((function(input) { "use strict"; ${code}\n})(JSON.parse(${JSON.stringify(serialized ?? "{}")})))
      } catch (error) {
        // A getter or toJSON can itself throw. Format its exception once,
        // without chasing a chain of failing diagnostic hooks.
        let message = "The evaluator diagnostic could not be serialized.";
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const diagnostic = error !== null && typeof error === "object" && !(error instanceof Error)
              ? encode(error) : error;
            message = describe(diagnostic);
            break;
          } catch (secondary) {
            error = secondary;
          }
        }
        throw encode(message);
      }`,
      "evaluator.js",
      { compileOnly: serialized === undefined },
    );
    if (!result.error && serialized === undefined) {
      result.value.dispose();
      return;
    }
    const handle = result.error ?? result.value;
    // QuickJS getString stops at NUL. Unquote caught diagnostics before
    // measuring them. Engine failures such as syntax errors arrive directly.
    const encoded = result.error && context.typeof(handle) === "string";
    const raw = handle.consume((value) => context.getString(value));
    const output: string = encoded ? JSON.parse(raw) : raw;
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
