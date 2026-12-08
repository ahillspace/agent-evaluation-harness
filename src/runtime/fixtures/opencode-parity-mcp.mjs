import { createInterface } from "node:readline";
import { readFileSync, appendFileSync } from "node:fs";

const fixture = JSON.parse(readFileSync(process.argv[2], "utf8"));
const respond = (request, result) =>
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`,
  );

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(process.argv[3], `${JSON.stringify(request)}\n`);
  if (request.id === undefined) continue;
  switch (request.method) {
    case "initialize":
      respond(request, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "parity-fixture", version: "1" },
        instructions: "MCP_PARITY_SERVER_INSTRUCTIONS",
      });
      break;
    case "tools/list":
      respond(request, { tools: fixture.tools });
      break;
    case "tools/call":
      respond(
        request,
        request.params.name === "fail"
          ? {
              isError: true,
              content: [{ type: "text", text: "MCP_PARITY_TOOL_ERROR" }],
            }
          : fixture.result,
      );
      break;
    case "resources/list":
      respond(request, {
        resources: [
          {
            name: "Fixture docs",
            uri: "fixture://docs",
            mimeType: "text/plain",
          },
        ],
      });
      break;
    case "resources/templates/list":
      respond(request, { resourceTemplates: [] });
      break;
    case "resources/read":
      respond(request, {
        contents: [
          {
            uri: request.params.uri,
            mimeType: "text/plain",
            text: "MCP_PARITY_RESOURCE_CONTENT",
          },
        ],
      });
      break;
    case "prompts/list":
      respond(request, { prompts: [] });
      break;
    default:
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unknown method" } })}\n`,
      );
  }
}
