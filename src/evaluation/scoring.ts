import type {
  AnswerFormat,
  EvaluatorSettings,
  Json,
  Verdict,
} from "../contracts.js";
import { gradeCustom } from "./custom.js";
import {
  compareTypedAnswer,
  isTypedReference,
  validateReference,
  type ValidatedReference,
} from "./typed-answers.js";
import {
  compareNullableDecimals,
  decimalsMatch,
  matchesNumericPolicy,
  numericExplanation,
} from "./decimal.js";
import {
  decodeCompatibleJson,
  selectAnswer,
  selectRepresentation,
  unwrapsSingleton,
} from "./answer-policy.js";
import {
  referenceAnswerValue,
  validateSubmittedAnswer,
} from "../contracts/answer-format.js";
import { temporalValue } from "../contracts/temporal.js";
import { rowsMatch, rowSearchBudget } from "./row-matching.js";
import { errorMessage } from "../domain/errors.js";
import { canonical } from "../domain/identity.js";
import { validateEvaluationFormat } from "./submission-format.js";

function text(value: Json, settings: EvaluatorSettings): string {
  let result = typeof value === "string" ? value : canonical(value);
  if (settings.trimWhitespace) result = result.trim();
  if (settings.collapseWhitespace) result = result.replace(/\s+/g, " ");
  if (!settings.caseSensitive) result = result.toLocaleLowerCase("en-US");
  return result;
}
/** Canonical equality is a sufficient fast path; tolerance matching retains the complete inputs. */
function exactJsonKey(value: Json): string {
  if (Array.isArray(value))
    return `[${value.map(exactJsonKey).sort().join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${exactJsonKey(value[key]!)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function containsNumber(value: Json): boolean {
  return (
    typeof value === "number" ||
    (value !== null &&
      typeof value === "object" &&
      Object.values(value).some(containsNumber))
  );
}
function equivalent(
  expected: Json,
  answer: Json,
  settings: EvaluatorSettings,
  budget = rowSearchBudget(),
): boolean {
  if (typeof expected === "number" && typeof answer === "number")
    return decimalsMatch(
      expected,
      answer,
      settings.absoluteTolerance,
      settings.relativeTolerance,
    );
  if (Array.isArray(expected) && Array.isArray(answer)) {
    if (expected.length !== answer.length) return false;
    if (settings.arrayOrderMatters)
      return expected.every((item, index) =>
        equivalent(item, answer[index]!, settings, budget),
      );
    if (exactJsonKey(expected) === exactJsonKey(answer)) return true;
    if (
      (!containsNumber(expected) && !containsNumber(answer)) ||
      (settings.absoluteTolerance === 0 && settings.relativeTolerance === 0)
    )
      return false;
    if (expected.length > 500)
      throw new Error(
        "Tolerance-dependent unordered JSON comparison exceeds the 500-item search limit.",
      );
    return rowsMatch(
      expected.length,
      (left, right) =>
        equivalent(expected[left]!, answer[right]!, settings, budget),
      answer.length,
      budget,
    );
  }
  if (
    expected !== null &&
    answer !== null &&
    typeof expected === "object" &&
    typeof answer === "object" &&
    !Array.isArray(expected) &&
    !Array.isArray(answer)
  ) {
    const keys = Object.keys(expected);
    return (
      keys.length === Object.keys(answer).length &&
      keys.every(
        (key) =>
          Object.hasOwn(answer, key) &&
          equivalent(expected[key]!, answer[key]!, settings, budget),
      )
    );
  }
  return expected === answer;
}
function numericListMatches(
  expected: Json[],
  answer: Json[],
  settings: EvaluatorSettings,
): boolean {
  if (expected.length !== answer.length) return false;
  const match = (left: Json, right: Json) =>
    left === null || right === null
      ? left === right
      : decimalsMatch(
          left,
          right,
          settings.absoluteTolerance,
          settings.relativeTolerance,
        );
  if (settings.arrayOrderMatters)
    return expected.every((value, index) => match(value, answer[index]!));
  const sorted = answer.toSorted(compareNullableDecimals);
  if (
    expected
      .toSorted(compareNullableDecimals)
      .every((value, index) => match(value, sorted[index]!))
  )
    return true;
  // A fixed absolute tolerance permits uncrossing every pair in a valid assignment.
  if (settings.relativeTolerance === 0) return false;
  return rowsMatch(expected.length, (left, right) =>
    match(expected[left]!, answer[right]!),
  );
}
async function evaluate(
  reference: ValidatedReference,
  answer: Json,
  format?: AnswerFormat,
): Promise<Verdict> {
  const { settings } = reference;
  let { expected } = reference;
  if (settings.mode === "auto") {
    const typed = compareTypedAnswer(reference, answer, format);
    if (typed) return typed;
  } else if (settings.mode !== "custom") {
    expected = referenceAnswerValue(expected);
  }
  let mode = settings.mode;
  if (mode === "auto")
    mode =
      typeof expected === "number"
        ? "numeric"
        : typeof expected === "string"
          ? "text"
          : "json";
  answer = selectRepresentation(
    answer,
    settings,
    format?.type === "scalar" &&
      (typeof expected === "number" || typeof expected === "string") &&
      answer !== expected,
    mode === "text" && typeof expected === "string"
      ? (literal) => text(expected, settings) === text(literal, settings)
      : undefined,
  );
  if (mode === "custom")
    return (
      validateEvaluationFormat(format, answer, settings) ??
      gradeCustom(expected, answer, settings.code ?? "")
    );
  if (
    mode === "json" &&
    settings.representationPolicy !== "strict" &&
    typeof answer === "string" &&
    typeof expected !== "string"
  )
    answer = decodeCompatibleJson(answer);
  const invalid = validateEvaluationFormat(format, answer, settings);
  if (invalid) return invalid;
  let correct = false;
  if (mode === "numeric") {
    correct = matchesNumericPolicy(expected, answer, settings);
    // Preview compares the whole verdict. Preserve the original generic
    // wording for unrounded plain values in both Auto and Numeric modes.
    if (
      settings.decimalPlaces !== undefined ||
      (isTypedReference(reference.expected) &&
        reference.expected.type === "numeric")
    )
      return {
        status: correct ? "correct" : "incorrect",
        explanation: numericExplanation(correct, settings.decimalPlaces),
      };
  } else if (mode === "text") {
    if (expected === null || answer === null) correct = expected === answer;
    else if (settings.dateComparison) {
      const reference = temporalValue(expected, settings.dateComparison);
      correct =
        reference !== undefined &&
        reference === temporalValue(answer, settings.dateComparison);
    } else correct = text(expected, settings) === text(answer, settings);
  } else if (mode === "exact")
    correct = equivalent(expected, answer, {
      ...settings,
      absoluteTolerance: 0,
      relativeTolerance: 0,
      arrayOrderMatters: true,
    });
  else if (
    settings.mode === "auto" &&
    format?.type === "list" &&
    (format.itemType === "integer" || format.itemType === "decimal") &&
    Array.isArray(expected) &&
    Array.isArray(answer)
  ) {
    correct = numericListMatches(expected, answer, settings);
  } else {
    correct = equivalent(expected, answer, settings);
  }
  return {
    status: correct ? "correct" : "incorrect",
    explanation: correct
      ? `Answer matches the expected ${mode} value.`
      : `Answer does not match the expected ${mode} value.`,
  };
}
export async function grade(
  expected: Json,
  answer: Json,
  settings: EvaluatorSettings,
  format?: AnswerFormat,
): Promise<Verdict> {
  try {
    const reference = validateReference(expected, settings);
    if (settings.referenceDisposition === "needs_review")
      return {
        status: "unscorable",
        explanation: settings.referenceNote ?? "The reference requires review.",
        details: { reason: "reference_review", path: "" },
      };
    const selected = selectAnswer(answer, settings);
    if (selected.missing)
      return {
        status: "incorrect",
        explanation: "The configured answer path is missing.",
        details: {
          reason: "answer_path_missing",
          path: settings.answerPath ?? "",
        },
      };
    // A selector can address a cell inside a valid public collection. For an
    // external wrapper, the selected value must satisfy the public format.
    if (
      format &&
      (settings.answerPath || unwrapsSingleton(answer, settings)) &&
      validateSubmittedAnswer(format, answer).ok
    )
      format = undefined;
    const result = await evaluate(reference, selected.value, format);
    return result.status === "incorrect" && result.details === undefined
      ? {
          ...result,
          details: {
            reason: "value_mismatch",
            path: settings.answerPath ?? "",
          },
        }
      : result;
  } catch (error) {
    return { status: "error", explanation: errorMessage(error) };
  }
}
