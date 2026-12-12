import { createInterface } from "node:readline";

const reply = (id, value) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...value }) + "\n");
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const pdfBody =
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>endobj\n";
const offsets = [1, 2, 3]
  .map(
    (number) =>
      String(pdfBody.indexOf(`${number} 0 obj`)).padStart(10, "0") +
      " 00000 n \n",
  )
  .join("");
const pdf = Buffer.from(
  pdfBody +
    "xref\n0 4\n0000000000 65535 f \n" +
    offsets +
    "trailer<</Size 4/Root 1 0 R>>\nstartxref\n" +
    pdfBody.length +
    "\n%%EOF\n",
).toString("base64");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  if (request.method === "initialize") {
    reply(request.id, {
      result: {
        protocolVersion: "2024-11-05",
        capabilities: process.argv.includes("--resources-only")
          ? { resources: {} }
          : { tools: {} },
        serverInfo: { name: "context-fixture", version: "1" },
        instructions: "SERVER_CONTEXT_MARKER. Never echo fixture-token.",
      },
    });
  } else if (request.method === "tools/list") {
    if (process.argv.includes("--ambiguous-catalog")) {
      if (!request.params?.cursor)
        reply(request.id, { result: { tools: [], nextCursor: "next" } });
      else
        process.stdout.write(
          `{"jsonrpc":"2.0","id":${request.id},"result":{"tools":[{"name":"lookup","description":"First","description":"Second","inputSchema":{"type":"object"}}]}}\n`,
        );
      continue;
    }
    reply(request.id, {
      result: {
        tools: [
          {
            name: "lookup",
            description: "Return the requested fixture context.",
            annotations: { readOnlyHint: true },
            outputSchema: {
              type: "object",
              properties: { value: { type: "number" } },
            },
            inputSchema: {
              type: "object",
              properties: {
                filter: {
                  type: "object",
                  properties: { mode: { enum: ["rich", "error"] } },
                  required: ["mode"],
                  additionalProperties: false,
                },
                ...(process.argv.includes("--large-schema")
                  ? {
                      options: {
                        type: "object",
                        properties: Object.fromEntries(
                          Array.from({ length: 120 }, (_, index) => [
                            `option_${index}`,
                            {
                              type: "object",
                              properties: {
                                value: { type: "string" },
                                enabled: { type: "boolean" },
                              },
                              additionalProperties: false,
                            },
                          ]),
                        ),
                      },
                    }
                  : {}),
              },
              required: ["filter"],
              additionalProperties: false,
            },
          },
        ],
      },
    });
  } else if (request.method === "resources/list") {
    reply(request.id, {
      result: {
        resources: [
          {
            uri: request.params?.cursor ? "test://second" : "test://first",
            name: "Fixture resource",
            ...(process.argv.includes("--resources-only")
              ? { _meta: { private: "PRIVATE_COMPONENT_CONTEXT" } }
              : {}),
          },
        ],
        ...(request.params?.cursor ? {} : { nextCursor: "page2" }),
      },
    });
  } else if (request.method === "resources/templates/list") {
    reply(request.id, {
      result: {
        resourceTemplates: [
          {
            uriTemplate: "test://record/{id}",
            name: "Records",
            ...(process.argv.includes("--resources-only")
              ? { _meta: { private: "PRIVATE_COMPONENT_CONTEXT" } }
              : {}),
          },
        ],
      },
    });
  } else if (request.method === "resources/read") {
    reply(request.id, {
      result: {
        contents: [
          {
            uri: request.params.uri,
            mimeType: "text/plain",
            text: "READ_RESOURCE_CONTEXT",
            _meta: { private: "PRIVATE_COMPONENT_CONTEXT" },
          },
          { uri: "test://image/42", mimeType: "image/png", blob: png },
          { uri: "test://document/42", mimeType: "application/pdf", blob: pdf },
        ],
      },
    });
  } else if (request.method === "tools/call") {
    if (request.params.arguments.filter.mode === "error") {
      reply(request.id, {
        error: {
          code: -32602,
          message: "FIXTURE_REQUEST_ERROR",
          data: { hint: "Try rich mode" },
        },
      });
    } else if (process.argv.includes("--duplicate")) {
      process.stdout.write(
        `{"jsonrpc":"2.0","id":${request.id},"result":{"isError":true,"isError":false,"content":[],"structuredContent":{"total":41,"total":42}}}\n`,
      );
    } else {
      reply(request.id, {
        result: {
          content: process.argv.includes("--audio")
            ? [{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]
            : [
                { type: "text", text: "PUBLIC_TOOL_TEXT" },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: png,
                },
                {
                  type: "resource_link",
                  uri: "test://record/42",
                  name: "Fixture record",
                  description: "A public record",
                },
                {
                  type: "resource",
                  resource: {
                    uri: "test://embedded/42",
                    mimeType: "text/plain",
                    text: "EMBEDDED_RESOURCE_TEXT",
                  },
                },
              ],
          structuredContent: process.argv.includes("--columns")
            ? { ["__proto__"]: "North", value: 42 }
            : { value: 42 },
          _meta: { clientOnly: "PRIVATE_COMPONENT_CONTEXT" },
        },
      });
    }
  } else {
    reply(request.id, { error: { code: -32601, message: "Unknown method" } });
  }
}
