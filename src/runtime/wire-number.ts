import { preservesNumber } from "../contracts/json-numbers.js";

// Defer the error to JSON validation so the enclosing protocol can still
// record usage, correlate a rejection or return an immutable answer receipt.
export function wireNumber(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  return typeof value === "number" &&
    (!context?.source || !preservesNumber(context.source, value))
    ? NaN
    : value;
}
