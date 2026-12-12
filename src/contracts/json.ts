import { z } from "zod";

export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };

// A recursive Zod union tries multiple parsers per cell and its record parser
// drops own __proto__ keys. Build an independent JSON snapshot in one pass.
function copyJson(value: unknown): Json {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (Array.isArray(value)) return Array.from(value, copyJson);
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null)
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, copyJson(item)]),
      );
  }
  throw new TypeError("Invalid JSON value.");
}

export const jsonSchema: z.ZodType<Json> = z
  .custom<Json>()
  .transform((value, context) => {
    try {
      return copyJson(value);
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected a JSON value with finite numbers.",
      });
      return z.NEVER;
    }
  })
  .describe("A JSON value with finite numbers.");

// SQLite JSON functions accept up to 1,000 nested arrays and objects.
export const sqliteJsonDepth = 1000;
export function fitsJsonDepth(value: unknown, maxContainers: number): boolean {
  if (value === null || typeof value !== "object") return true;
  if (maxContainers <= 0) return false;
  for (const item of Array.isArray(value) ? value : Object.values(value))
    if (!fitsJsonDepth(item, maxContainers - 1)) return false;
  return true;
}
