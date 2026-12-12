import { createHash, randomUUID } from "node:crypto";
import { canonical, serialize } from "../contracts/canonical.js";

export { canonical };

export function id(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
export function now(): string {
  return new Date().toISOString();
}

export function hashBytes(serialized: string): string {
  return createHash("sha256").update(serialized).digest("hex");
}
export function digest(value: unknown): string {
  return hashBytes(canonical(value));
}

// Older replay keys retained only a hash. Check the original host order and
// the English default used by previous installations when the locale changes.
export function matchesLegacyDigest(value: unknown, expected: string): boolean {
  return [undefined, "en-US"].some(
    (locale) =>
      hashBytes(serialize(value, new Intl.Collator(locale).compare)) ===
      expected,
  );
}
