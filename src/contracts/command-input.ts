export const MAX_COMMAND_BYTES = 8_000_000;

export function decodeUtf8(bytes: Uint8Array | ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Input must use valid UTF-8 encoding.");
  }
}

export function serializeCommand(input: unknown): string {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("JSON numbers must be finite.");
    return value;
  });
}
