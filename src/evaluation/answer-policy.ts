import {
  answerFormatSchema,
  type EvaluatorSettings,
  type Json,
} from "../contracts.js";
import { assertUniqueJsonMembers } from "../contracts/json-members.js";
import { JsonNumberError, parseExactJson } from "../contracts/json-numbers.js";
import { validateEvaluationFormat } from "./submission-format.js";

/** Only replace literal text if it can be decoded losslessly. */
export function decodeCompatibleJson(text: string): Json {
  try {
    const parsed = parseExactJson(text) as Json;
    assertUniqueJsonMembers(text);
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof JsonNumberError)
      return text;
    // Node's JSON reviver visits nested values recursively, even for literal text.
    if (
      error instanceof RangeError &&
      error.message === "Maximum call stack size exceeded"
    )
      return text;
    throw error;
  }
}

export function unwrapsSingleton(
  answer: Json,
  settings: EvaluatorSettings,
): answer is [Json] {
  return (
    settings.unwrapSingleton === true &&
    Array.isArray(answer) &&
    answer.length === 1
  );
}

/** A one-cell row and an opt-in singleton are alternatives, never successive conversions. */
export function selectRepresentation(
  answer: Json,
  settings: EvaluatorSettings,
  compatibleScalar: boolean,
  matchesLiteral?: (text: string) => boolean,
): Json {
  if (settings.representationPolicy !== "strict" && compatibleScalar) {
    const cell = singleCell(answer, settings);
    if (cell !== undefined) {
      // A literal string can itself look like an encoded one-cell result.
      if (typeof answer === "string" && matchesLiteral?.(answer)) return answer;
      return cell;
    }
  }
  return unwrapsSingleton(answer, settings) ? answer[0] : answer;
}

function singleCell(
  answer: Json,
  settings: EvaluatorSettings,
): Json | undefined {
  let value =
    typeof answer === "string" ? decodeCompatibleJson(answer) : answer;
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.type === "table" &&
    Array.isArray(value.rows) &&
    Object.keys(value).every((key) => ["type", "columns", "rows"].includes(key))
  ) {
    if (value.rows.length !== 1) return undefined;
    if (value.columns !== undefined) {
      const format = answerFormatSchema.safeParse({
        type: "table",
        columns: value.columns,
      });
      if (
        !format.success ||
        validateEvaluationFormat(format.data, value.rows, settings)
      )
        return undefined;
    }
    value = value.rows;
  }
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const row = value[0]!;
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  const cells = Object.values(row);
  return cells.length === 1 &&
    (cells[0] === null || typeof cells[0] !== "object")
    ? cells[0]!
    : undefined;
}

export function selectAnswer(
  answer: Json,
  settings: EvaluatorSettings,
): { value: Json; missing: boolean } {
  let value = answer;
  if (settings.answerPath) {
    for (const encoded of settings.answerPath.slice(1).split("/")) {
      const key = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
      if (
        value === null ||
        typeof value !== "object" ||
        !Object.hasOwn(value, key)
      )
        return { value: null, missing: true };
      if (Array.isArray(value)) {
        if (!/^(0|[1-9][0-9]*)$/.test(key))
          return { value: null, missing: true };
        value = value[Number(key)]!;
      } else value = value[key]!;
    }
  }
  return { value, missing: false };
}
