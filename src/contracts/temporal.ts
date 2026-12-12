import type { Json } from "../contracts.js";

function validDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!;
}

const date = String.raw`(\d{4}-\d{2}-\d{2})`;
const time = String.raw`([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?`;
const zone = String.raw`([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)`;
const calendarTimestamp = new RegExp(`^${date}[Tt ]${time}${zone}?$`);
export const instantTimestamp = new RegExp(
  `^${date}[Tt]${time}(?!-00:00$)${zone}$`,
);

export type TemporalMode = "date" | "datetime" | "calendar_date" | "instant";

/** Calendar comparisons preserve the written date; instants require a known offset. */
export function parseTemporal(value: Json, mode: TemporalMode) {
  if (typeof value !== "string" || value.length > 80) return undefined;
  if (validDate(value))
    return mode === "date" || mode === "calendar_date" ? value : undefined;
  if (mode === "date") return undefined;
  const pattern =
    mode === "calendar_date" ? calendarTimestamp : instantTimestamp;
  const match = pattern.exec(value);
  if (!match || !validDate(match[1]!)) return undefined;
  if (mode === "calendar_date") return match[1];
  const milliseconds = Date.parse(
    `${match[1]}T${match[2]}:${match[3]}:${match[4]}${match[6]}`,
  );
  if (!Number.isFinite(milliseconds)) return undefined;
  return { milliseconds, fraction: match[5] ?? "" };
}

export function temporalValue(
  value: Json,
  mode: TemporalMode,
): string | undefined {
  const parsed = parseTemporal(value, mode);
  if (typeof parsed !== "object") return parsed;
  const fraction = parsed.fraction.replace(/0+$/, "").padEnd(3, "0");
  return new Date(parsed.milliseconds)
    .toISOString()
    .replace(/\.000Z$/, `.${fraction}Z`);
}
