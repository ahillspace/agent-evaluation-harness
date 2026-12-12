import type { EvaluatorSettings, Json } from "../contracts.js";

import { alignDecimals, parseDecimal } from "../contracts/numeric.js";
export {
  parseDecimal,
  isIntegerDecimal,
  type Decimal,
} from "../contracts/numeric.js";

const abs = (value: bigint) => (value < 0n ? -value : value);

export function decimalsMatch(
  expected: Json,
  actual: Json,
  absoluteTolerance: number,
  relativeTolerance: number,
): boolean {
  const left = parseDecimal(expected),
    right = parseDecimal(actual);
  const absolute = parseDecimal(absoluteTolerance),
    relative = parseDecimal(relativeTolerance);
  if (!left || !right || !absolute || !relative) return false;
  const [a, b, scale] = alignDecimals(left, right);
  const difference = { coefficient: abs(a - b), scale };
  const relativeBound = {
    coefficient: abs(left.coefficient) * relative.coefficient,
    scale: left.scale + relative.scale,
  };
  return [absolute, relativeBound].some((bound) => {
    const [distance, limit] = alignDecimals(difference, bound);
    return distance <= limit;
  });
}

export function compareDecimals(left: Json, right: Json): number {
  const a = parseDecimal(left),
    b = parseDecimal(right);
  if (!a || !b) throw new Error("Ranking requires valid decimal values.");
  const [x, y] = alignDecimals(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function compareNullableDecimals(x: Json, y: Json) {
  if (x === y) return 0;
  if (x === null) return -1;
  if (y === null) return 1;
  return compareDecimals(x, y);
}

/** Round exact decimals at half boundaries away from zero. */
export function roundedDecimal(
  value: Json,
  places: number,
): bigint | undefined {
  const decimal = parseDecimal(value);
  if (!decimal) return undefined;
  if (decimal.scale <= places)
    return decimal.coefficient * 10n ** BigInt(places - decimal.scale);
  const divisor = 10n ** BigInt(decimal.scale - places);
  const magnitude = abs(decimal.coefficient);
  const rounded =
    magnitude / divisor + ((magnitude % divisor) * 2n >= divisor ? 1n : 0n);
  return decimal.coefficient < 0n ? -rounded : rounded;
}

export function numericExplanation(
  correct: boolean,
  places: number | undefined,
) {
  if (places === undefined)
    return correct
      ? "The numeric value matches the frozen decimal tolerances."
      : "The numeric value differs beyond the frozen tolerances or is invalid.";
  const precision = `${places} decimal ${places === 1 ? "place" : "places"}`;
  return correct
    ? `The numeric values match after rounding to ${precision}.`
    : `The submitted value is invalid or differs after rounding to ${precision}.`;
}

export function matchesNumericPolicy(
  left: Json,
  right: Json,
  {
    decimalPlaces: places,
    absoluteTolerance,
    relativeTolerance,
  }: EvaluatorSettings,
): boolean {
  if (places === undefined)
    return decimalsMatch(left, right, absoluteTolerance, relativeTolerance);
  const a = roundedDecimal(left, places),
    b = roundedDecimal(right, places);
  return a !== undefined && b !== undefined && a === b;
}
