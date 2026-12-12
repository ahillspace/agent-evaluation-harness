import type {
  AnswerFormat,
  EvaluatorSettings,
  Question,
} from "../contracts.js";
import {
  referenceAnswerValue,
  validateSubmittedAnswer,
} from "../contracts/answer-format.js";
import { MAX_ANSWER_ITEMS } from "../contracts/answer-limits.js";
import { AppError } from "../domain/errors.js";
import { unwrapsSingleton } from "../evaluation/answer-policy.js";

type ItemType = Extract<AnswerFormat, { type: "list" }>["itemType"] | "row";

/** Resolve a non-root pointer against the submission schema, without reading private rows. */
function selectedType(
  format: AnswerFormat,
  path: string,
): ItemType | undefined {
  if (format.type === "scalar") return undefined;
  const [index = "", ...rest] = path.slice(1).split("/");
  if (!/^(0|[1-9][0-9]*)$/.test(index) || Number(index) >= MAX_ANSWER_ITEMS)
    return undefined;
  if (format.type === "list")
    return !rest.length || format.itemType === "json"
      ? format.itemType
      : undefined;
  if (!rest.length) return "row";
  if (rest.length !== 1) return undefined;
  const column = rest[0]!.replace(/~1/g, "/").replace(/~0/g, "~");
  return format.columns.find((c) => c.name === column)?.type;
}

function acceptsEncodedArray(settings: EvaluatorSettings): boolean {
  // Text compares serialized collections. Compatible JSON and Auto decode strings.
  return (
    settings.mode === "text" ||
    (settings.representationPolicy !== "strict" &&
      (settings.mode === "json" || settings.mode === "auto"))
  );
}

function canCarryCollection(
  selected: ItemType,
  format: AnswerFormat,
  expected: Question["expected"],
  settings: EvaluatorSettings,
): boolean {
  if (selected === "json") return true;
  // Auto accepts an empty result state as a typed object or [], never an encoded string.
  if (
    settings.mode === "auto" &&
    expected &&
    typeof expected === "object" &&
    !Array.isArray(expected) &&
    expected.type === "empty_table"
  ) {
    if (selected !== "row" || format.type !== "table") return false;
    // The literal "empty_table" needs a string column. Dates and numbers
    // also admit strings for the optional fields, but booleans do not.
    return (
      format.columns.some(
        ({ name, type }) => name === "type" && type === "string",
      ) &&
      format.columns.every(
        ({ name, type }) =>
          name === "type" ||
          ((name === "reason" || name === "explanation") && type !== "boolean"),
      )
    );
  }
  return selected === "string" && acceptsEncodedArray(settings);
}

// Explain only the public container and selection. In particular, never decide
// whether to show the singleton hint from the number of reference rows.
function collectionGuidance(
  format: AnswerFormat,
  settings: EvaluatorSettings,
  selected?: ItemType,
): string | undefined {
  const path = settings.answerPath;
  if (!path) {
    if (!settings.unwrapSingleton || format.type !== "list") return;
    selected = format.itemType;
  }
  if (
    selected !== "json" &&
    !(selected === "string" && acceptsEncodedArray(settings))
  )
    return;
  const encoding =
    selected === "string"
      ? "a JSON string containing the complete result array"
      : "the complete result array";
  const spelling =
    selected === "string" && settings.mode === "text"
      ? " Text compares the encoded spelling. Use compact JSON with no whitespace outside strings. Sort each object's keys in ascending UTF-16 code unit order."
      : "";
  if (!path)
    return `If you submit a list with one item, that item is unwrapped. Put ${encoding} in that item.${spelling}`;
  const location = "JSON Pointer " + JSON.stringify(path);
  const wrapping =
    settings.unwrapSingleton && selected === "json"
      ? " If the selected array has one item, wrap it in one extra array because one layer is removed."
      : "";
  return `Keep the declared outer format. At ${location}, submit ${encoding}.${spelling}${wrapping}`;
}

/** Check the managed submission shape. Only launch requires public pointer instructions. */
export function managedAnswerGuidance(
  {
    id,
    expected,
    answerFormat: format,
    text,
    context,
    evaluationGuidance,
  }: Question,
  settings: EvaluatorSettings,
  phase: "launch" | "rescore" = "launch",
): string | undefined {
  if (!format || settings.referenceDisposition === "needs_review") return;
  const value = referenceAnswerValue(expected);
  let selected: ItemType | undefined;
  if (settings.answerPath) {
    selected = selectedType(format, settings.answerPath);
    if (!selected)
      throw new AppError(
        "invalid_input",
        `Question ${id} has a ${format.type} format that cannot contain the configured answer path. Select the root value or a path within the submitted format.`,
      );
    // A JSON list declares no nested field names. Only the author can make
    // such a selector public. Match the complete pointer, never a prefix.
    const pointer = settings.answerPath;
    if (
      phase === "launch" &&
      format.type === "list" &&
      pointer.indexOf("/", 1) !== -1 &&
      ![text, context, evaluationGuidance].some(
        (field) =>
          field?.includes(JSON.stringify(pointer)) ||
          field?.split(/\s+/).includes(pointer),
      )
    )
      throw new AppError(
        "invalid_input",
        `Question ${id} selects a field inside a JSON list. In the public question, context or evaluation guidance, include the exact JSON Pointer ${JSON.stringify(pointer)} in double quotes or change the selection.`,
      );
  } else if (format.type !== "scalar" && unwrapsSingleton(value, settings)) {
    selected = format.type === "list" ? format.itemType : "row";
  }

  // A custom evaluator defines its own comparison shape.
  if (settings.mode === "custom") return;
  const guidance = collectionGuidance(format, settings, selected);
  if (selected && Array.isArray(value)) {
    if (canCarryCollection(selected, format, expected, settings))
      return guidance;
    throw new AppError(
      "invalid_input",
      `Question ${id} requires a collection for ${settings.mode} comparison. The selected type is ${selected}. Check the answer path and singleton unwrapping.`,
    );
  }
  if (settings.mode === "auto" || settings.mode === "numeric") return guidance;

  // Text trims the whole scalar, never individual strings inside serialized rows.
  const spelling =
    settings.mode === "text" &&
    settings.trimWhitespace &&
    typeof value === "string"
      ? value.trim()
      : value;
  if (!validateSubmittedAnswer(format, spelling).ok)
    throw new AppError(
      "invalid_input",
      `Question ${id} requires a reference spelling that the managed answer format cannot accept in ${settings.mode} mode. Revise its representation or choose Auto comparison.`,
    );
  return guidance;
}
