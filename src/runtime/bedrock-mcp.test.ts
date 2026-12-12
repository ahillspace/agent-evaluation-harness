import { it, expect } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { invokeBedrock } from "./bedrock.js";
import { createProcessSupervisor } from "./platform.js";
import type { AgentConfig, Json } from "../contracts.js";

interface WireRequest {
  system: Array<{ text: string }>;
  toolConfig?: {
    tools: Array<{
      toolSpec: {
        name: string;
        description: string;
        inputSchema: { json: Json };
      };
    }>;
  };
  messages: Array<{
    content: Array<{
      toolResult?: { status: string; content: Array<Record<string, Json>> };
    }>;
  }>;
}

it.each([
  "tools",
  "resources",
  "unsupported-audio",
  "duplicate-fields",
  "selected-catalog",
  "unfiltered-catalog",
])(
  "delivers MCP context or an explicit evidence or content failure for %s",
  async (scenario) => {
    const resourcesOnly = scenario === "resources";
    const ambiguousCatalog = scenario.endsWith("-catalog");
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-bedrock-mcp-"));
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    const requests: WireRequest[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const parsed = JSON.parse(body) as WireRequest;
      requests.push(parsed);
      const index = requests.length;
      const resourceCalls = [
        { name: "fixture_mcp_list_resources", input: {} },
        { name: "fixture_mcp_list_resources", input: { cursor: "page2" } },
        { name: "fixture_mcp_list_resource_templates", input: {} },
        { name: "fixture_mcp_read_resource", input: { uri: "test://first" } },
      ];
      const resource = resourcesOnly ? resourceCalls[index - 1] : undefined;
      const tool = parsed.toolConfig?.tools.find(
        (candidate) =>
          candidate.toolSpec.name ===
          (resourcesOnly ? resource?.name : "fixture_lookup"),
      )?.toolSpec;
      const content =
        tool && (resourcesOnly ? resource : index <= 2)
          ? [
              {
                toolUse: {
                  toolUseId: `call${index}`,
                  name: tool.name,
                  input: resource?.input ?? {
                    filter: { mode: index === 1 ? "error" : "rich" },
                  },
                },
              },
            ]
          : [{ text: "Completed" }];
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          output: { message: { role: "assistant", content } },
          stopReason:
            tool && (resourcesOnly ? resource : index <= 2)
              ? "tool_use"
              : "end_turn",
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      await supervisor.recover();
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No fixture port");
      const agent: AgentConfig = {
        harness: "bedrock",
        model: "fixture",
        systemPrompt: "Configured instructions",
        settings: { maxTurns: 6 },
        tools: ["*"],
        connections: [
          {
            connectionId: "fixture",
            provider: "amazon-bedrock",
            settings: {
              baseUrl: `http://127.0.0.1:${address.port}`,
              region: "us-east-1",
            },
            credentialFields: ["apiKey"],
          },
        ],
      };
      const invocation = invokeBedrock({
        agent,
        directory,
        prompt: "Inspect the fixture",
        role: "target",
        mcp: [
          {
            name: "fixture",
            command: process.execPath,
            args: [
              fileURLToPath(
                new URL("./fixtures/mcp-context.mjs", import.meta.url),
              ),
              ...(resourcesOnly ? ["--resources-only"] : []),
              ...(scenario === "tools" ? ["--columns"] : []),
              ...(scenario === "unsupported-audio" ? ["--audio"] : []),
              ...(scenario === "duplicate-fields" ? ["--duplicate"] : []),
              ...(ambiguousCatalog ? ["--ambiguous-catalog"] : []),
            ],
            env: {},
            tools: scenario === "selected-catalog" ? ["lookup"] : [],
          },
        ],
        env: { AWS_BEARER_TOKEN_BEDROCK: "fixture-token" },
        supervisor,
        timeoutMs: 20_000,
        signal: AbortSignal.timeout(20_000),
        sanitize: (value) => value.replaceAll("fixture-token", "[REDACTED]"),
      });
      if (ambiguousCatalog) {
        await expect(invocation).rejects.toMatchObject({
          code: "evidence_failure",
          message: expect.stringMatching(/duplicate/i),
          toolActivity: false,
        });
        expect(requests).toHaveLength(0);
        return;
      }
      if (scenario === "duplicate-fields") {
        await expect(invocation).rejects.toMatchObject({
          code: "evidence_failure",
          message: expect.stringMatching(/duplicate/i),
          toolActivity: true,
        });
        expect(requests).toHaveLength(2);
        return;
      }
      if (scenario === "unsupported-audio") {
        await expect(invocation).rejects.toMatchObject({
          code: "unsupported_tool_content",
          toolActivity: true,
        });
        expect(requests).toHaveLength(2);
        return;
      }
      const result = await invocation;
      expect(result.text).toBe("Completed");
      expect(requests).toHaveLength(resourcesOnly ? 5 : 3);
      expect(requests[0]!.system[0]!.text).toBe(agent.systemPrompt);
      expect(JSON.stringify(requests[0]!.system)).toContain(
        "SERVER_CONTEXT_MARKER",
      );
      expect(JSON.stringify(requests)).not.toContain("fixture-token");
      if (resourcesOnly) {
        expect(
          requests[0]!.toolConfig!.tools.map((tool) => tool.toolSpec.name),
        ).toEqual([
          "fixture_mcp_list_resources",
          "fixture_mcp_list_resource_templates",
          "fixture_mcp_read_resource",
          "answer_submit_answer",
        ]);
        for (const [index, marker] of [
          [1, "page2"],
          [2, "test://second"],
          [3, "test://record/{id}"],
          [4, "READ_RESOURCE_CONTEXT"],
        ] as const) {
          const result =
            requests[index]!.messages.at(-1)!.content[0]!.toolResult!;
          expect(result.status).toBe("success");
          expect(JSON.stringify(result)).toContain(marker);
          expect(JSON.stringify(result)).not.toContain(
            "PRIVATE_COMPONENT_CONTEXT",
          );
        }
        const readContent =
          requests[4]!.messages.at(-1)!.content[0]!.toolResult!.content;
        expect(readContent).toContainEqual({
          image: { format: "png", source: { bytes: expect.any(String) } },
        });
        expect(readContent).toContainEqual({
          document: {
            name: "MCP resource",
            format: "pdf",
            source: { bytes: expect.any(String) },
          },
        });
        expect(JSON.stringify(readContent)).toContain("test://image/42");
        expect(JSON.stringify(readContent)).toContain("test://document/42");
        return;
      }
      expect(
        requests[0]!.toolConfig!.tools[0]!.toolSpec.inputSchema.json,
      ).toMatchObject({
        properties: {
          filter: {
            type: "object",
            properties: { mode: { enum: ["rich", "error"] } },
            required: ["mode"],
            additionalProperties: false,
          },
        },
      });
      const description =
        requests[0]!.toolConfig!.tools[0]!.toolSpec.description;
      expect(description).toContain('"readOnlyHint":true');
      expect(description).toContain('"outputSchema"');
      expect(description).toContain('"value":{"type":"number"}');
      const error = requests[1]!.messages.at(-1)!.content[0]!.toolResult!;
      expect(error.status).toBe("error");
      expect(JSON.stringify(error)).toContain("FIXTURE_REQUEST_ERROR");
      expect(JSON.stringify(error)).toContain("Try rich mode");
      const rich = requests[2]!.messages.at(-1)!.content[0]!.toolResult!;
      expect(rich.status).toBe("success");
      expect(rich.content).toContainEqual({ text: "PUBLIC_TOOL_TEXT" });
      const row = { ["__proto__"]: "North", value: 42 };
      expect(result.transcript).toContainEqual(
        expect.objectContaining({
          type: "tool.completed",
          data: expect.objectContaining({ structuredContent: row }),
        }),
      );
      expect(rich.content).toContainEqual({ json: row });
      expect(
        rich.content.some((block: Record<string, Json>) => block.image),
      ).toBe(true);
      expect(JSON.stringify(rich)).toContain("test://record/42");
      expect(JSON.stringify(rich)).toContain("EMBEDDED_RESOURCE_TEXT");
      expect(JSON.stringify(rich)).not.toContain("PRIVATE_COMPONENT_CONTEXT");
    } finally {
      await supervisor.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  25_000,
);
