import { isUtf8 } from "node:buffer";
import type { Readable } from "node:stream";

// Only the bridge emits these diagnostics. Provider stderr stays private.
export const invalidMcpOutput = "MCP returned invalid UTF-8.";
export const duplicateMcpOutput = "MCP returned duplicate JSON fields.";
export const oversizedMcpOutput = "The MCP process exceeded its output limit.";

/** Bound each frame before decoding. A malformed request can receive a
 * parse error, but a malformed provider response invalidates the stream. */
export async function* mcpLines(
  stream: Readable,
  availableBytes: () => number,
  invalidUtf8: "fail" | "reject" = "fail",
) {
  const parts: Buffer[] = [];
  let length = 0;
  function decode() {
    const frame = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
    parts.length = 0;
    length = 0;
    if (!isUtf8(frame)) {
      if (invalidUtf8 === "reject") return "";
      throw new Error(invalidMcpOutput);
    }
    return frame.toString("utf8").replace(/\r$/, "");
  }
  for await (const chunk of stream) {
    const bytes: Buffer = chunk;
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      length += end - start;
      if (length > availableBytes()) throw new Error(oversizedMcpOutput);
      parts.push(bytes.subarray(start, end));
      if (newline < 0) break;
      yield decode();
      start = newline + 1;
    }
  }
  if (length) yield decode();
}
