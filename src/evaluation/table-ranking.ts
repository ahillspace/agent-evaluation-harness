import type { EvaluatorSettings, Json } from "../contracts.js";
import { temporalValue } from "../contracts/temporal.js";
import { compareDecimals } from "./decimal.js";

type Row = Record<string, Json>;

function compareCodePoints(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index)!;
    const b = right.codePointAt(index)!;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

function temporalRank(value: Json, mode: Parameters<typeof temporalValue>[1]) {
  const normalized = temporalValue(value, mode)!;
  if (mode === "date" || mode === "calendar_date") return normalized;
  // An offset can put the UTC year outside 0000-9999. Use epoch nanoseconds
  // so signed extended years and submillisecond instants keep their order.
  const [second, fraction] = normalized.slice(0, -1).split(".");
  return (
    BigInt(Date.parse(`${second}Z`)) * 1_000_000n +
    BigInt(fraction!.padEnd(9, "0"))
  );
}

export function rowComparator(
  columns: { name: string; type: string }[],
  settings: EvaluatorSettings,
  keys: NonNullable<EvaluatorSettings["sortOrder"]>,
) {
  const compareText = settings.collation
    ? new Intl.Collator(settings.collation.locale, settings.collation).compare
    : compareCodePoints;
  const ordering = keys.map(({ column, direction }) => {
    const { type } = columns.find((item) => item.name === column)!;
    const mode =
      settings.columnRules?.[column]?.dateComparison ??
      (type === "date" || type === "datetime" ? type : undefined);
    const compare = (a: Json, b: Json) => {
      if (a === b) return 0;
      if (a === null || b === null) return a === null ? -1 : 1;
      if (type === "integer" || type === "decimal")
        return compareDecimals(a, b);
      if (!mode) return compareText(String(a), String(b));
      const x = temporalRank(a, mode),
        y = temporalRank(b, mode);
      return x < y ? -1 : x > y ? 1 : 0;
    };
    return { column, direction, compare };
  });
  return (left: Row, right: Row, source?: [Row, Row]): number => {
    for (const { column, direction, compare } of ordering) {
      const order = compare(left[column]!, right[column]!);
      if (order) return direction === "asc" ? order : -order;
      // A displayed tie caused by rounding does not activate the next key.
      if (source && compare(source[0][column]!, source[1][column]!) !== 0)
        return 0;
    }
    return 0;
  };
}
