import type { Json } from "./json.js";

function object(value: Json | undefined): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function publicEntry(entry: Json): Json {
  if (!object(entry)) return entry;
  const { _meta, ...fields } = entry;
  return fields;
}

/** Only MCP envelopes, content blocks and resources own client-only metadata.
 * Keep ordinary data, including structuredContent columns named _meta, intact. */
export function publicMcpResult(result: Json): Json {
  if (!object(result)) return result;
  const { _meta, ...fields } = result;
  for (const key of ["resources", "resourceTemplates", "contents"]) {
    const entries = fields[key];
    if (Array.isArray(entries)) fields[key] = entries.map(publicEntry);
  }
  if (Array.isArray(fields.content))
    fields.content = fields.content.map((entry) => {
      const block = publicEntry(entry);
      if (object(block) && object(block.resource))
        block.resource = publicEntry(block.resource);
      return block;
    });
  return fields;
}
