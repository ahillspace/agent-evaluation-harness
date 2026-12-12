type KeyOrder = (a: string, b: string) => number;
export function serialize(value: unknown, compare?: KeyOrder): string {
  if (Array.isArray(value))
    return `[${value.map((v) => serialize(v, compare)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compare)
      .map((key) => `${JSON.stringify(key)}:${serialize(record[key], compare)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export function canonical(value: unknown): string {
  // Default string ordering uses UTF-16 code units, independent of the host locale.
  return serialize(value);
}
