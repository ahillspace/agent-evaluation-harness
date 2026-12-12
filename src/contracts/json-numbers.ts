import { duplicateJsonPaths } from "./json-members.js";

// Compare valid JSON tokens by significant digits and scale. Never expand an
// exponent or impose the evaluator's numeric-string limits on wire numbers.
function decimalKey(token: string): string {
  const [mantissa, exponent = "0"] = token.split(/[eE]/u);
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = (whole!.replace("-", "") + fraction).replace(/^0+/u, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = Number(exponent) - fraction.length + (digits.length - end);
  return `${token.startsWith("-") ? "-" : ""}${digits.slice(0, end)}e${power}`;
}

export function preservesNumber(source: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const saved = String(value);
  return source === saved || decimalKey(source) === decimalKey(saved);
}

export class ExactJsonError extends Error {
  constructor(
    message: string,
    readonly path: (number | string)[] = [],
  ) {
    super(message);
  }
}

export class DuplicateJsonMemberError extends ExactJsonError {}

export function parseExactJson(text: string): unknown {
  const issue: { parent?: object; path: (number | string)[] } = { path: [] };
  const result: unknown = JSON.parse(
    text,
    function (
      this: object,
      key: string,
      value: unknown,
      context?: { source?: string },
    ) {
      // Revivers visit children first. Follow only the first error back to the
      // root so importers can locate its record without reparsing the file.
      if (issue.parent) {
        if (value !== issue.parent) return value;
      } else {
        if (typeof value !== "number") return value;
        if (!context?.source)
          throw new ExactJsonError(
            "This browser cannot verify JSON number precision. Update your browser or use the CLI.",
          );
        if (preservesNumber(context.source, value)) return value;
      }
      issue.path.push(Array.isArray(this) ? Number(key) : key);
      issue.parent = this;
      return value;
    },
  );
  if (issue.parent)
    throw new ExactJsonError(
      "JSON numbers must be finite and retain their precision. Quote exact values as strings where supported.",
      issue.path.slice(0, -1).reverse(), // Omit the reviver's synthetic root key.
    );
  const duplicate = duplicateJsonPaths(text).next();
  if (!duplicate.done)
    throw new DuplicateJsonMemberError(
      "Duplicate JSON member name.",
      duplicate.value,
    );
  return result;
}
