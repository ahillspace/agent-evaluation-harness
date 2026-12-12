import { MAX_ANSWER_ITEMS } from "../contracts/answer-limits.js";
import type {
  AnswerFormat,
  EvaluatorSettings,
  Json,
  Verdict,
} from "../contracts.js";
import {
  compareDecimals,
  matchesNumericPolicy,
  isIntegerDecimal,
  parseDecimal,
  roundedDecimal,
} from "./decimal.js";
import { temporalValue } from "../contracts/temporal.js";
import { rowComparator } from "./table-ranking.js";
import { rowsMatch, rowSearchBudget } from "./row-matching.js";
import { columnAliasMap, renameSubmittedColumns } from "./column-aliases.js";
import { validateEvaluationFormat } from "./submission-format.js";
import { referenceAnswerValue } from "../contracts/answer-format.js";
import { decodeCompatibleJson, selectRepresentation } from "./answer-policy.js";

type ObjectValue = { [key: string]: Json };
type Settings = EvaluatorSettings;
interface Column {
  name: string;
  type: string;
  nullable: boolean;
}
interface Table {
  columns: Column[];
  rows: ObjectValue[];
}
interface ReferenceTable extends Table {
  aliases: Map<string, string>;
}
export interface ValidatedReference {
  expected: Json;
  settings: Settings;
  table?: ReferenceTable;
}
const states = new Set([
  "empty_table",
  "null_scalar",
  "unanswerable",
  "clarification",
]);
const referenceTypes = new Set(["string", "numeric", "table", ...states]);
const types = new Set([
  "string",
  "decimal",
  "integer",
  "boolean",
  "date",
  "datetime",
]);
const record = (value: Json): value is ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const verdict = (
  correct: boolean,
  explanation: string,
  details?: Json,
): Verdict => ({
  status: correct ? "correct" : "incorrect",
  explanation,
  ...(!correct
    ? { details: details ?? { reason: "value_mismatch", path: "" } }
    : {}),
});

function normalized(value: string, settings: Settings): string {
  let result = value.normalize("NFKC");
  if (settings.trimWhitespace) result = result.trim();
  if (settings.collapseWhitespace) result = result.replace(/\s+/gu, " ");
  return settings.caseSensitive ? result : result.toLocaleLowerCase("en-US");
}

function dateValue(value: Json, dateOnly: boolean): string | undefined {
  return temporalValue(value, dateOnly ? "date" : "datetime");
}

function validCell(value: Json, column: Column): boolean {
  if (value === null) return column.nullable;
  if (column.type === "decimal") return parseDecimal(value) !== undefined;
  if (column.type === "integer") return isIntegerDecimal(value);
  if (column.type === "date" || column.type === "datetime")
    return dateValue(value, column.type === "date") !== undefined;
  return typeof value === column.type;
}

function readTable(value: ObjectValue, submissionSettings?: Settings): Table {
  if (
    !Array.isArray(value.columns) ||
    !value.columns.length ||
    value.columns.length > 100 ||
    !Array.isArray(value.rows) ||
    value.rows.length > MAX_ANSWER_ITEMS
  ) {
    throw new Error(
      "A typed table requires 1-100 columns and at most 10,000 rows.",
    );
  }
  const names = new Set<string>();
  const columns = value.columns.map((column): Column => {
    if (
      !record(column) ||
      typeof column.name !== "string" ||
      !column.name ||
      typeof column.type !== "string" ||
      !types.has(column.type) ||
      names.has(column.name)
    )
      throw new Error(
        "Table columns require unique names and supported types.",
      );
    if (column.nullable !== undefined && typeof column.nullable !== "boolean")
      throw new Error("Column nullable must be a boolean.");
    names.add(column.name);
    return {
      name: column.name,
      type:
        (column.type === "date" || column.type === "datetime") &&
        submissionSettings?.columnRules?.[column.name]?.dateComparison
          ? "string"
          : column.type,
      // A valid submitted declaration cannot override the public null rules.
      nullable: submissionSettings !== undefined || column.nullable === true,
    };
  });
  const rows = value.rows.map((row) => {
    if (
      !record(row) ||
      Object.keys(row).length !== columns.length ||
      columns.some(
        (column) =>
          !Object.hasOwn(row, column.name) ||
          !validCell(row[column.name]!, column),
      )
    )
      throw new Error(
        "Table rows must satisfy every declared column, type, and null rule.",
      );
    return row;
  });
  return { columns, rows };
}

function cellMatches(
  expected: Json,
  actual: Json,
  column: Column,
  settings: Settings,
): boolean {
  settings = { ...settings, ...settings.columnRules?.[column.name] };
  if (expected === null || actual === null) return expected === actual;
  if (column.type === "integer" && !isIntegerDecimal(actual)) return false;
  if (
    settings.dateComparison &&
    ["string", "date", "datetime"].includes(column.type)
  ) {
    const reference = temporalValue(expected, settings.dateComparison);
    return (
      reference !== undefined &&
      reference === temporalValue(actual, settings.dateComparison)
    );
  }
  if (column.type === "decimal" || column.type === "integer")
    return matchesNumericPolicy(expected, actual, settings);
  if (column.type === "string")
    return (
      typeof expected === "string" &&
      typeof actual === "string" &&
      normalized(expected, settings) === normalized(actual, settings)
    );
  if (column.type === "date" || column.type === "datetime")
    return (
      dateValue(expected, column.type === "date") ===
      dateValue(actual, column.type === "date")
    );
  return expected === actual;
}

/** Only matching uses display precision. Ties and distinct rows use the source values. */
function rowKey(
  row: ObjectValue,
  columns: Column[],
  settings: Settings,
  purpose: "source" | "match",
): string | undefined {
  const values: Json[] = [];
  for (const column of columns) {
    const value = row[column.name]!;
    const policy = { ...settings, ...settings.columnRules?.[column.name] };
    if (value === null) {
      values.push(null);
      continue;
    }
    if (
      policy.dateComparison &&
      ["string", "date", "datetime"].includes(column.type)
    ) {
      const temporal = temporalValue(value, policy.dateComparison);
      if (temporal === undefined) return undefined;
      values.push(temporal);
    } else if (column.type === "string")
      values.push(normalized(value as string, policy));
    else if (column.type === "integer" || column.type === "decimal") {
      if (column.type === "integer" && !isIntegerDecimal(value))
        return undefined;
      if (purpose === "match" && policy.decimalPlaces !== undefined) {
        const rounded = roundedDecimal(value, policy.decimalPlaces);
        if (rounded === undefined) return undefined;
        values.push(rounded.toString());
        continue;
      }
      const decimal = parseDecimal(value);
      if (!decimal) return undefined;
      let { coefficient, scale } = decimal;
      while (scale > 0 && coefficient % 10n === 0n) {
        coefficient /= 10n;
        scale--;
      }
      values.push(`${coefficient}:${scale}`);
    } else if (column.type === "date" || column.type === "datetime") {
      const temporal = dateValue(value, column.type === "date");
      if (temporal === undefined) return undefined;
      values.push(temporal);
    } else values.push(value);
  }
  return JSON.stringify(values);
}
function matchesByKey(
  choices: ObjectValue[],
  submitted: ObjectValue[],
  columns: Column[],
  settings: Settings,
): boolean {
  const counts = new Map<string, number>();
  for (const row of choices) {
    const key = rowKey(row, columns, settings, "match");
    if (key === undefined) return false;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const row of submitted) {
    const key = rowKey(row, columns, settings, "match");
    if (key === undefined) return false;
    const remaining = counts.get(key) ?? 0;
    if (!remaining) return false;
    counts.set(key, remaining - 1);
  }
  return true;
}

function validateOrderingKeys(
  keys: Json | undefined,
  table?: Table,
  aliases?: Map<string, string>,
): void {
  if (keys === undefined) return;
  const names = new Set(table?.columns.map((column) => column.name));
  if (
    !Array.isArray(keys) ||
    !keys.length ||
    keys.some(
      (key) =>
        typeof key !== "string" || !names.delete(aliases?.get(key) ?? key),
    )
  )
    throw new Error("Ordering keys must name unique declared columns.");
}

function compareTables(
  expected: ObjectValue,
  gold: ReferenceTable,
  answer: ObjectValue,
  settings: Settings,
  format?: AnswerFormat,
): Verdict {
  const { aliases } = gold;
  let actual: Table;
  try {
    const renamed = renameSubmittedColumns(answer, aliases);
    const invalid = validateEvaluationFormat(
      format,
      renamed.rows ?? null,
      settings,
    );
    if (invalid) return invalid;
    actual = readTable(renamed, settings);
    validateOrderingKeys(renamed.order_by, actual, aliases);
  } catch (error) {
    return verdict(
      false,
      `Invalid submitted table: ${(error as Error).message}`,
      { reason: "invalid_submission", path: "" },
    );
  }
  // A public string column can still have an evaluator-specific temporal rule.
  for (const [column, rule] of Object.entries(settings.columnRules ?? {})) {
    const mode = rule.dateComparison;
    if (!mode) continue;
    const row = actual.rows.findIndex(
      (item) =>
        item[column] !== null &&
        temporalValue(item[column]!, mode) === undefined,
    );
    if (row >= 0)
      return verdict(
        false,
        `Row ${row + 1}, column ${column} does not satisfy the declared temporal policy.`,
        { reason: "invalid_submission", path: `/${row}`, row, column },
      );
  }
  const sort = settings.topK?.orderBy ?? settings.sortOrder;
  const rank = sort && rowComparator(gold.columns, settings, sort);
  // A distinct class keeps its highest-ranked member, regardless of pool order.
  if (rank) gold = { ...gold, rows: gold.rows.toSorted(rank) };
  if (settings.duplicateRows === "distinct") {
    const distinct = (rows: ObjectValue[], columns: Column[]) => {
      const seen = new Set<string>();
      return rows.filter((row) => {
        const key = rowKey(row, columns, settings, "source");
        if (key === undefined)
          throw new Error("Cannot establish the declared distinct row grain.");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    gold = { ...gold, rows: distinct(gold.rows, gold.columns) };
    actual.rows = distinct(actual.rows, actual.columns);
  }
  const count = settings.topK
    ? Math.min(settings.topK.count, gold.rows.length)
    : gold.rows.length;
  if (count !== actual.rows.length)
    return verdict(
      false,
      `Expected ${count} rows; received ${actual.rows.length}.`,
      {
        reason: "row_count",
        path: "",
        expectedCount: count,
        actualCount: actual.rows.length,
      },
    );
  if (gold.columns.length !== actual.columns.length)
    return verdict(
      false,
      "The submitted column count differs from the expected table.",
      {
        reason: "column_count",
        path: "",
        expectedCount: gold.columns.length,
        actualCount: actual.columns.length,
      },
    );
  const mapping = gold.columns.map((column, index) =>
    settings.allowColumnPermutation
      ? actual.columns.findIndex((candidate) => candidate.name === column.name)
      : index,
  );
  const columnsMatch = gold.columns.every((column, index) => {
    const candidate = actual.columns[mapping[index]!];
    return (
      candidate?.name === column.name &&
      (candidate.type === column.type ||
        (!!settings.columnRules?.[column.name]?.dateComparison &&
          candidate.type === "string") ||
        (["decimal", "integer"].includes(column.type) &&
          ["decimal", "integer"].includes(candidate.type)))
    );
  });
  if (!columnsMatch)
    return verdict(
      false,
      "The submitted columns differ from the expected names, types, or order.",
      { reason: "column_schema", path: "" },
    );
  let remainingChecks = gold.rows.length * gold.columns.length + 250_000;
  const matchRow = (left: ObjectValue, right: ObjectValue) =>
    gold.columns.every((column, index) => {
      if (--remainingChecks < 0)
        throw new Error(
          "Table comparison exceeds the bounded comparison budget. Narrow the result or use more specific checks.",
        );
      return cellMatches(
        left[column.name]!,
        right[actual.columns[mapping[index]!]!.name]!,
        column,
        settings,
      );
    });
  const search = rowSearchBudget();
  const fixedColumns = gold.columns.filter(({ name, type }) => {
    if (type !== "decimal" && type !== "integer") return true;
    const rule = { ...settings, ...settings.columnRules?.[name] };
    // Integer values cannot differ by a positive amount smaller than one.
    return (
      rule.decimalPlaces !== undefined ||
      (rule.relativeTolerance === 0 &&
        (rule.absoluteTolerance === 0 ||
          (type === "integer" && rule.absoluteTolerance < 1)))
    );
  });
  const tolerant = gold.columns.filter(
    (column) => !fixedColumns.includes(column),
  );
  const matchCandidates = (
    choices: ObjectValue[],
    submitted: ObjectValue[],
  ) => {
    if (choices.length === 1 && submitted.length === 1)
      return matchRow(choices[0]!, submitted[0]!);
    // Never consume partial exact assignments when tolerances can overlap.
    if (matchesByKey(choices, submitted, gold.columns, settings)) return true;
    if (fixedColumns.length === gold.columns.length) return false;
    // Constant reference cells (including tied ranks) impose the same
    // requirement on every submission, so only varying cells affect assignment.
    const changing = tolerant.filter(({ name }) =>
      choices.some((row) => row[name] !== choices[0]![name]),
    );
    const varying = changing[0] ?? tolerant[0]!;
    if (
      changing.length <= 1 &&
      (settings.columnRules?.[varying.name]?.relativeTolerance ??
        settings.relativeTolerance) === 0
    ) {
      const order = (a: ObjectValue, b: ObjectValue) => {
        const x = a[varying.name]!,
          y = b[varying.name]!;
        if (x === y) return 0;
        if (x === null) return -1;
        if (y === null) return 1;
        return compareDecimals(x, y);
      };
      // With fixed absolute tolerance the earliest compatible choice is safe:
      // swapping crossed matches preserves both. A cutoff can leave choices unused.
      const candidates = choices.toSorted(order);
      let cursor = 0;
      for (const row of submitted.toSorted(order)) {
        while (
          cursor < candidates.length &&
          !matchRow(candidates[cursor]!, row)
        )
          cursor++;
        if (cursor === candidates.length) return false;
        cursor++;
      }
      return true;
    }
    return rowsMatch(
      submitted.length,
      (i, j) => matchRow(choices[j]!, submitted[i]!),
      choices.length,
      search,
    );
  };
  const matchGroup = (pool: ObjectValue[], submitted: ObjectValue[]) => {
    if (
      pool.length === 1 ||
      !fixedColumns.length ||
      fixedColumns.length === gold.columns.length
    )
      return matchCandidates(pool, submitted);
    // Partition on all cells whose comparison defines an equality key.
    const groups = new Map<
      string,
      { choices: ObjectValue[]; submitted: ObjectValue[] }
    >();
    for (const row of pool) {
      const key = rowKey(row, fixedColumns, settings, "match")!;
      const group = groups.get(key);
      if (group) group.choices.push(row);
      else groups.set(key, { choices: [row], submitted: [] });
    }
    for (const row of submitted) {
      const group = groups.get(rowKey(row, fixedColumns, settings, "match")!);
      if (!group || group.submitted.length === group.choices.length)
        return false;
      group.submitted.push(row);
    }
    for (const group of groups.values())
      if (
        group.submitted.length &&
        !matchCandidates(group.choices, group.submitted)
      )
        return false;
    return true;
  };
  const ordered =
    settings.tableOrder === "ordered" ||
    (settings.tableOrder !== "unordered" && expected.ordered === true);
  if (!sort && !ordered)
    return verdict(
      matchGroup(gold.rows, actual.rows),
      settings.duplicateRows === "distinct"
        ? "Compared distinct rows in any order, ignoring repeated copies."
        : "Compared the full table as an unordered collection, preserving duplicate rows.",
      {
        reason: "row_membership",
        path: "",
        expectedCount: gold.rows.length,
        actualCount: actual.rows.length,
      },
    );
  const keys = settings.orderBy ?? expected.order_by;
  if (!sort && !keys) {
    const mismatch = gold.rows.findIndex(
      (row, index) => !matchRow(row, actual.rows[index]!),
    );
    return verdict(mismatch < 0, "Compared every row in the expected order.", {
      reason: "ordered_row_mismatch",
      path: mismatch < 0 ? "" : `/${mismatch}`,
      row: mismatch,
    });
  }
  const pool = gold.rows;
  if (rank) {
    const mismatch = actual.rows.findIndex(
      (row, index) =>
        index > 0 &&
        rank(actual.rows[index - 1]!, row, [pool[index - 1]!, pool[index]!]) >
          0,
    );
    if (mismatch >= 0)
      return verdict(
        false,
        "The row order violates the declared ordering and collation.",
        { reason: "sort_order", path: `/${mismatch}`, row: mismatch },
      );
  }
  const tieColumns = rank
    ? []
    : (keys as string[]).map((key) =>
        gold.columns.find((column) => column.name === key)!,
      );
  const tied = (left: ObjectValue, right: ObjectValue) =>
    rank
      ? rank(left, right) === 0
      : rowKey(left, tieColumns, settings, "source") ===
        rowKey(right, tieColumns, settings, "source");
  // Compare against exact reference ranks. Only the cutoff group may be partial.
  let start = 0;
  while (start < count) {
    let end = start + 1;
    while (end < pool.length && tied(pool[start]!, pool[end]!)) end++;
    if (!matchGroup(pool.slice(start, end), actual.rows.slice(start, end)))
      return verdict(
        false,
        "Values or ranking differ outside the allowed tied groups.",
        {
          reason: "rank_group_mismatch",
          path: `/${start}`,
          groupStart: start,
          groupEndExclusive: end,
        },
      );
    start = end;
  }
  return verdict(
    true,
    "Values and ranking match; rows with equal ordering keys can appear in either order.",
  );
}

function normalizeSubmittedAnswer(
  expected: ObjectValue,
  answer: Json,
  settings: Settings,
): Json {
  if (
    settings.representationPolicy !== "strict" &&
    expected.type === "table" &&
    typeof answer === "string"
  ) {
    const parsed = decodeCompatibleJson(answer);
    if (Array.isArray(parsed) || record(parsed)) answer = parsed;
  }
  if (record(answer) && Object.hasOwn(answer, "type")) return answer;
  if (
    expected.type === "numeric" &&
    (typeof answer === "number" || typeof answer === "string")
  )
    return { type: "numeric", value: answer };
  if (expected.type === "string" && typeof answer === "string")
    return { type: "string", value: answer };
  if (expected.type === "table" && Array.isArray(answer)) {
    const column =
      Array.isArray(expected.columns) && expected.columns.length === 1
        ? expected.columns[0]
        : undefined;
    const rows =
      column &&
      record(column) &&
      typeof column.name === "string" &&
      answer.every((value) => value === null || typeof value !== "object")
        ? answer.map((value) => ({ [column.name as string]: value }))
        : answer;
    return { type: "table", columns: expected.columns!, rows };
  }
  if (expected.type === "table" && record(answer) && Array.isArray(answer.rows))
    return {
      ...answer,
      type: "table",
      columns:
        answer.columns === undefined ? expected.columns! : answer.columns,
    };
  if (expected.type === "null_scalar" && answer === null)
    return { type: "null_scalar" };
  if (
    expected.type === "empty_table" &&
    Array.isArray(answer) &&
    !answer.length
  )
    return { type: "empty_table" };
  return answer;
}

/** Validate private reference structure and policy before publication or comparison. */
export function validateReference(
  expected: Json,
  settings: Settings,
): ValidatedReference {
  const typed = isTypedReference(expected) ? expected : undefined;
  const table = typed?.type === "table" ? readTable(typed) : undefined;
  if (
    table &&
    settings.mode !== "auto" &&
    settings.mode !== "custom" &&
    (settings.sortOrder ||
      settings.orderBy ||
      settings.tableOrder !== "expected" ||
      settings.collation ||
      settings.duplicateRows === "distinct" ||
      settings.allowColumnPermutation ||
      Object.keys(settings.columnAliases ?? {}).length)
  )
    throw new Error(
      "Table ordering, duplicate and column mapping policies require Auto comparison.",
    );
  if (
    settings.collation &&
    !Intl.Collator.supportedLocalesOf(settings.collation.locale).length
  )
    throw new Error(
      `Unsupported sorting locale: ${settings.collation.locale}.`,
    );
  if (settings.sortOrder) {
    if (
      !table ||
      !settings.sortOrder.length ||
      new Set(settings.sortOrder.map((key) => key.column)).size !==
        settings.sortOrder.length ||
      settings.sortOrder.some(
        (key) => !table.columns.some((column) => column.name === key.column),
      )
    )
      throw new Error(
        "Explicit ordering requires unique declared table columns.",
      );
    if (settings.tableOrder === "unordered" || settings.topK)
      throw new Error(
        "Explicit ordering cannot combine with unordered tables or top-k ordering.",
      );
  }
  if (table && settings.unwrapSingleton)
    throw new Error(
      "Singleton unwrapping cannot apply to a typed table; its outer array represents rows.",
    );
  if (typed && states.has(typed.type) && !validState(typed))
    throw new Error(
      "The expected answer state contains contradictory or unsupported fields.",
    );
  if (
    typed?.type === "numeric" &&
    typed.value_type !== undefined &&
    typed.value_type !== "integer" &&
    typed.value_type !== "decimal"
  )
    throw new Error("Numeric value_type must be integer or decimal.");
  if (
    (settings.topK || Object.keys(settings.columnRules ?? {}).length) &&
    (settings.mode !== "auto" || !table)
  )
    throw new Error(
      "Column rules and top-k require Auto comparison with a typed table.",
    );
  if (
    settings.decimalPlaces !== undefined &&
    !(
      settings.mode === "numeric" ||
      (settings.mode === "auto" &&
        (typeof expected === "number" || typed?.type === "numeric" || !!table))
    )
  )
    throw new Error(
      "Decimal places require numeric comparison or an Auto numeric or typed table reference.",
    );
  if (
    settings.dateComparison &&
    !(
      (settings.mode === "text" || settings.mode === "auto") &&
      (typeof expected === "string" || typed?.type === "string")
    )
  )
    throw new Error(
      "A scalar date policy requires text comparison or an Auto string reference. Use column rules for tables.",
    );
  if (
    settings.mode === "numeric" &&
    parseDecimal(referenceAnswerValue(expected)) === undefined
  )
    throw new Error("Numeric comparison requires a valid numeric reference.");
  if (
    table &&
    typed?.ordered !== undefined &&
    typeof typed.ordered !== "boolean"
  )
    throw new Error("The table ordered declaration must be a boolean.");
  if (
    typed?.type === "numeric" &&
    (typed.value === undefined ||
      parseDecimal(typed.value) === undefined ||
      (typed.value_type === "integer" && !isIntegerDecimal(typed.value)))
  )
    throw new Error("The expected numeric value is invalid.");
  if (
    typed?.type === "string" &&
    (typeof typed.value !== "string" ||
      (typed.aliases !== undefined &&
        (!Array.isArray(typed.aliases) ||
          typed.aliases.some((value) => typeof value !== "string"))))
  )
    throw new Error("The expected string value or aliases are invalid.");
  validateOrderingKeys(settings.orderBy ?? typed?.order_by, table);
  if (table) {
    for (const [name, rule] of Object.entries(settings.columnRules ?? {})) {
      const column = table.columns.find((item) => item.name === name);
      if (!column)
        throw new Error(
          `Column rule ${name} is not a declared expected column.`,
        );
      if (
        (rule.decimalPlaces !== undefined ||
          rule.absoluteTolerance !== undefined ||
          rule.relativeTolerance !== undefined) &&
        !["decimal", "integer"].includes(column.type)
      )
        throw new Error(`Numeric rules require a numeric column: ${name}.`);
      if (
        rule.dateComparison &&
        (!["date", "datetime", "string"].includes(column.type) ||
          table.rows.some(
            (row) =>
              row[name] !== null &&
              temporalValue(row[name]!, rule.dateComparison!) === undefined,
          ))
      )
        throw new Error(
          `Temporal rules require valid reference dates: ${name}.`,
        );
    }
  } else if (
    Object.keys(settings.columnRules ?? {}).length ||
    Object.keys(settings.columnAliases ?? {}).length ||
    settings.topK
  )
    throw new Error(
      "Column and top-k policies require a typed table reference.",
    );
  if (settings.dateComparison) {
    const value = typed?.type === "string" ? typed.value! : expected;
    if (!table && temporalValue(value, settings.dateComparison) === undefined)
      throw new Error("The temporal reference is invalid.");
  }
  if (settings.topK && table) {
    const keys = settings.topK.orderBy;
    if (
      !settings.topK.referenceComplete ||
      !keys.length ||
      new Set(keys.map((key) => key.column)).size !== keys.length
    )
      throw new Error(
        "Top-k requires a complete pool and unique ordering columns.",
      );
    for (const key of keys)
      if (
        !table.columns.some((column) => column.name === key.column) ||
        table.rows.some((row) => row[key.column] === null)
      )
        throw new Error(
          "Top-k ordering keys must name declared, non-null columns.",
        );
  }
  if (!table) return { expected, settings };
  const aliases = columnAliasMap(
    table.columns.map((column) => column.name),
    settings.columnAliases ?? {},
  );
  return { expected, settings, table: { ...table, aliases } };
}

function validEnvelope(answer: ObjectValue): boolean {
  if (answer.type === "table")
    return (
      Object.keys(answer).every((key) =>
        ["type", "columns", "rows", "ordered", "order_by"].includes(key),
      ) &&
      (answer.ordered === undefined || typeof answer.ordered === "boolean")
    );
  if (answer.type === "string")
    return Object.keys(answer).every(
      (key) => key === "type" || key === "value",
    );
  if (answer.type === "numeric")
    return (
      Object.keys(answer).every((key) =>
        ["type", "value", "value_type"].includes(key),
      ) &&
      (answer.value_type === undefined ||
        answer.value_type === "decimal" ||
        (answer.value_type === "integer" &&
          answer.value !== undefined &&
          isIntegerDecimal(answer.value)))
    );
  return true;
}

function validState(value: ObjectValue): boolean {
  const allowed = new Set(["type", "reason", "explanation"]);
  if (value.type === "empty_table") allowed.add("rows");
  if (value.type === "null_scalar") allowed.add("value");
  return (
    Object.keys(value).every((key) => allowed.has(key)) &&
    (value.reason === undefined || typeof value.reason === "string") &&
    (value.explanation === undefined ||
      typeof value.explanation === "string") &&
    (value.type !== "empty_table" ||
      value.rows === undefined ||
      (Array.isArray(value.rows) && value.rows.length === 0)) &&
    (value.type !== "null_scalar" ||
      value.value === undefined ||
      value.value === null)
  );
}

function isTypedReference(
  value: Json,
): value is ObjectValue & { type: string } {
  return (
    record(value) &&
    typeof value.type === "string" &&
    referenceTypes.has(value.type)
  );
}

/** Return null for generic JSON; explicit typed states keep their semantic meaning. */
export function gradeTypedAnswer(
  expected: Json,
  answer: Json,
  settings: EvaluatorSettings,
  format?: AnswerFormat,
): Verdict | null {
  if (!isTypedReference(expected)) return null;
  try {
    return compareTypedAnswer(
      validateReference(expected, settings),
      answer,
      format,
    );
  } catch (error) {
    return {
      status: "error",
      explanation:
        error instanceof Error ? error.message : "Typed evaluation failed.",
    };
  }
}

function matchesString(
  expected: ObjectValue,
  submitted: Json | undefined,
  settings: Settings,
): boolean {
  if (typeof submitted !== "string") return false;
  const key = (value: string) =>
    settings.dateComparison
      ? temporalValue(value, settings.dateComparison)
      : normalized(value, settings);
  const actual = key(submitted);
  const aliases = (expected.aliases ?? []) as string[];
  return (
    actual !== undefined &&
    (actual === key(expected.value as string) ||
      aliases.some((alias) => actual === key(alias)))
  );
}

export function compareTypedAnswer(
  { expected, settings, table }: ValidatedReference,
  answer: Json,
  format?: AnswerFormat,
): Verdict | null {
  if (!isTypedReference(expected)) return null;
  answer = selectRepresentation(
    answer,
    settings,
    (expected.type === "numeric" || expected.type === "string") &&
      answer !== expected.value,
    expected.type === "string"
      ? (literal) => matchesString(expected, literal, settings)
      : undefined,
  );
  if (settings.representationPolicy === "strict" && format) {
    const invalid = validateEvaluationFormat(format, answer, settings);
    if (invalid) return invalid;
  }
  answer = normalizeSubmittedAnswer(expected, answer, settings);
  if (!record(answer) || answer.type !== expected.type)
    return verdict(
      false,
      `Expected answer type ${expected.type}; received a different answer state.`,
    );
  if (!validEnvelope(answer))
    return verdict(
      false,
      "The submitted answer contains contradictory or unsupported fields.",
      { reason: "invalid_submission", path: settings.answerPath ?? "" },
    );
  if (expected.type !== "table") {
    const invalid = validateEvaluationFormat(
      format,
      referenceAnswerValue(answer),
      settings,
    );
    if (invalid) return invalid;
  }
  if (states.has(expected.type))
    return validState(answer)
      ? verdict(true, `The ${expected.type} state matches.`)
      : verdict(
          false,
          "The submitted answer state contains contradictory or unsupported fields.",
          { reason: "invalid_answer_state", path: "" },
        );
  if (expected.type === "numeric") {
    const correct =
      answer.value !== undefined &&
      (expected.value_type !== "integer" || isIntegerDecimal(answer.value)) &&
      matchesNumericPolicy(expected.value!, answer.value, settings);
    const places = settings.decimalPlaces;
    if (places !== undefined) {
      const precision = `${places} decimal ${places === 1 ? "place" : "places"}`;
      return verdict(
        correct,
        correct
          ? `The numeric values match after rounding to ${precision}.`
          : `The submitted value is invalid or differs after rounding to ${precision}.`,
      );
    }
    return verdict(
      correct,
      correct
        ? "The numeric value matches the frozen decimal tolerances."
        : "The numeric value differs beyond the frozen tolerances or is invalid.",
    );
  }
  if (expected.type === "string") {
    const correct = matchesString(expected, answer.value, settings);
    return verdict(
      correct,
      correct
        ? "The normalized answer matches an accepted value."
        : "The answer does not match the expected value or its aliases.",
    );
  }
  return compareTables(expected, table!, answer, settings, format);
}
