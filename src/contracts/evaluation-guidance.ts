import type { AnswerFormat, EvaluatorSettings, Json } from "../contracts.js";

/** Only ordering rules left to the key can change when a reference is corrected. */
export function tableOrdering(settings: EvaluatorSettings, expected?: Json) {
  if (
    settings.mode !== "auto" ||
    !expected ||
    typeof expected !== "object" ||
    Array.isArray(expected) ||
    expected.type !== "table"
  )
    return;
  const rank = settings.topK?.orderBy ?? settings.sortOrder;
  if (rank?.length) return { rank };
  if (
    settings.tableOrder === "ordered" ||
    (settings.tableOrder === "expected" && expected.ordered === true)
  )
    return { ordered: true, keys: settings.orderBy ?? expected.order_by };
  return { ordered: false };
}

/** Describe public acceptance rules without reference answers or evaluator code. */
export function publicEvaluationGuidance(
  settings: EvaluatorSettings,
  expected?: Json,
  format?: AnswerFormat,
): string {
  const rules = [
    settings.representationPolicy === "strict"
      ? "Submit the declared answer format exactly."
      : "Submit the declared answer shape.",
  ];
  if (settings.mode === "custom") return rules[0]!;
  const typed =
    expected && typeof expected === "object" && !Array.isArray(expected)
      ? expected
      : undefined;
  const auto = settings.mode === "auto";
  const table = tableOrdering(settings, expected);
  if (table) {
    rules.push(
      settings.duplicateRows === "distinct"
        ? "Repeated identical rows are treated as one distinct row."
        : "Preserve duplicate rows and their multiplicity.",
    );
    const columns = new Set(
      format?.type === "table"
        ? format.columns.map((column) => column.name)
        : [],
    );
    const { rank } = table;
    if (rank) {
      rules.push(
        rank.every((key) => columns.has(key.column))
          ? `Sort rows by ${rank.map((key) => `${key.column} ${key.direction}`).join(", ")}.`
          : "Row order is required.",
      );
      if (settings.collation)
        rules.push(
          `Sorting uses locale ${settings.collation.locale}, numeric ordering ${settings.collation.numeric}, punctuation ignored ${settings.collation.ignorePunctuation}, sensitivity ${settings.collation.sensitivity}.`,
        );
    } else if (table.ordered) {
      const { keys } = table;
      rules.push(
        Array.isArray(keys) &&
          keys.length &&
          keys.every((key) => typeof key === "string" && columns.has(key))
          ? `Row order is required by ${keys.join(", ")}.`
          : "Row order is required.",
      );
    } else rules.push("Row order does not affect grading.");
  }
  const list =
    !table &&
    (format?.type === "list" ||
      format?.type === "table" ||
      Array.isArray(expected));
  const explicitJson = settings.mode === "json" || settings.mode === "exact";
  if (explicitJson)
    rules.push("Preserve JSON value types. JSON strings must match exactly.");
  if (list && (auto || explicitJson)) {
    rules.push(
      settings.mode === "exact" || settings.arrayOrderMatters
        ? "Array order matters. Preserve duplicate items."
        : "Array order does not matter. Preserve duplicate items.",
    );
    if (
      auto &&
      format?.type === "list" &&
      (format.itemType === "integer" || format.itemType === "decimal")
    )
      rules.push("Numeric strings and JSON numbers are compared by value.");
    else if (auto) rules.push("JSON strings must match exactly.");
  }
  if (
    table ||
    settings.mode === "text" ||
    (auto && (typeof expected === "string" || typed?.type === "string"))
  )
    rules.push(
      settings.dateComparison
        ? settings.dateComparison === "instant"
          ? "Dates are compared as timezone-qualified instants."
          : "Dates are compared by their written calendar date."
        : `Text comparison is ${settings.caseSensitive ? "case sensitive" : "case insensitive"}. Whitespace ${settings.collapseWhitespace ? "is normalized" : settings.trimWhitespace ? "is trimmed" : "is preserved"}.`,
    );
  if (
    table ||
    settings.mode === "numeric" ||
    settings.mode === "json" ||
    (auto &&
      (list || typeof expected === "number" || typed?.type === "numeric"))
  )
    rules.push(
      settings.decimalPlaces === undefined
        ? `Numeric tolerance is ${settings.absoluteTolerance} absolute and ${settings.relativeTolerance} relative.`
        : `Numeric values are rounded to ${settings.decimalPlaces} decimal places.`,
    );
  if (table && settings.columnRules)
    rules.push(
      `Column comparison rules are ${JSON.stringify(settings.columnRules)}.`,
    );
  return rules.join(" ");
}
