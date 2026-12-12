import { expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessCommand, record } from "./harness.js";
import { createProcessSupervisor } from "./platform.js";
import { CodexModelCatalog } from "./codex-model-catalog.js";
import type { Json } from "../contracts.js";

// Requires installed Codex; the only model endpoint is a rejecting loopback fixture.
it.skipIf(process.env.AEH_LOCAL_CODEX_WIRE !== "1").each([true, false])(
  "gives Codex the selected nested MCP schema and context with codeMode=%s",
  async (codeMode) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-codex-wire-"));
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    const requests: Json[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      requests.push(JSON.parse(body));
      if (!codeMode) {
        const turn = requests.length;
        const item =
          turn <= 2
            ? {
                type: "function_call",
                id: `item_${turn}`,
                call_id: `call_${turn}`,
                name: turn === 1 ? "lookup" : "submit_answer",
                namespace: turn === 1 ? "mcp__fixture" : "mcp__answer",
                arguments: JSON.stringify(
                  turn === 1 ? { filter: { mode: "rich" } } : { answer: 42 },
                ),
              }
            : {
                type: "message",
                id: "message_done",
                role: "assistant",
                content: [
                  { type: "output_text", text: "Recorded.", annotations: [] },
                ],
              };
        const result = {
          id: `response_${turn}`,
          object: "response",
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          {
            type: "response.created",
            response: { ...result, status: "in_progress", output: [] },
          },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: result },
        ])
          response.write(
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        response.end();
        return;
      }
      response.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: {
            message: "Local wire inspection complete",
            type: "invalid_request_error",
          },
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
      const home = path.join(directory, "codex-home");
      await mkdir(home);
      await writeFile(
        path.join(directory, "instructions.txt"),
        "Inspect the fixture tool.",
      );
      const format = path.join(directory, "answer-format.json");
      await writeFile(
        format,
        JSON.stringify({
          type: "scalar",
          valueType: "integer",
          nullable: false,
        }),
      );
      const codexCatalogPath = await new CodexModelCatalog(
        supervisor,
        directory,
      ).prepare({
        model: "gpt-6-luna",
        codeMode,
        directory,
        timeoutMs: 15_000,
      });
      const command = buildHarnessCommand({
        codexCatalogPath,
        agent: {
          harness: "codex",
          model: "gpt-6-luna",
          systemPrompt: "Inspect the fixture tool.",
          settings: { maxTurns: 2, codeMode },
          tools: ["lookup"],
          connections: [],
        },
        cwd: directory,
        prompt: "Inspect the fixture.",
        role: "target",
        timeoutMs: 20_000,
        answerFormatPath: format,
        mcp: [
          {
            name: "fixture",
            command: process.execPath,
            args: [
              fileURLToPath(
                new URL("./fixtures/mcp-context.mjs", import.meta.url),
              ),
              "--large-schema",
            ],
            env: {},
            tools: ["lookup"],
          },
        ],
        env: {
          CODEX_HOME: home,
          OPENAI_API_KEY: "local-fixture-only",
          OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        },
      });
      const result = await supervisor.run({
        ...command,
        timeoutMs: 20_000,
        maxOutputBytes: 1_000_000,
        processLimit: 8,
      });
      expect(result.timedOut, result.stderr).toBe(false);
      expect(requests).toHaveLength(codeMode ? 1 : 3);
      const definitions: Record<string, unknown>[] = [];
      const toolNames: unknown[] = [];
      const descriptions: string[] = [];
      const visit = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(visit);
        else if (record(value)) {
          if (value.name && typeof value.description === "string")
            descriptions.push(value.description);
          if (value.name)
            toolNames.push({ type: value.type, name: value.name });
          if (value.type === "function" && value.name === "lookup")
            definitions.push(value);
          Object.values(value).forEach(visit);
        }
      };
      visit(requests[0]);
      expect(definitions, JSON.stringify(toolNames)).toHaveLength(1);
      expect(definitions[0]!.parameters).toMatchObject({
        properties: {
          filter: {
            type: "object",
            properties: { mode: { enum: ["rich", "error"] } },
            required: ["mode"],
          },
          options: {
            properties: {
              option_119: { properties: { enabled: { type: "boolean" } } },
            },
          },
        },
        required: ["filter"],
      });
      const input = JSON.stringify(requests[0]);
      expect(input).toContain("SERVER_CONTEXT_MARKER");
      const offered = toolNames
        .filter(record)
        .filter((tool) => tool.type !== "namespace")
        .map((tool) => tool.name)
        .sort();
      if (codeMode) {
        expect(offered).toEqual(["exec", "lookup", "wait"]);
        expect(descriptions.join("\n")).not.toMatch(
          /apply_patch|spawn_agent|list_agents|request_user_input|send_message_to_user_async/,
        );
        expect(input).toContain("mcp__answer__submit_answer");
        expect(input).toMatch(/answer:\s*number/);
      } else {
        const answerDefinitions: Record<string, unknown>[] = [];
        const collectAnswer = (value: unknown) => {
          if (Array.isArray(value)) value.forEach(collectAnswer);
          else if (record(value)) {
            if (value.type === "function" && value.name === "submit_answer")
              answerDefinitions.push(value);
            Object.values(value).forEach(collectAnswer);
          }
        };
        collectAnswer(requests[0]);
        expect(answerDefinitions).toHaveLength(1);
        expect(answerDefinitions[0]!.parameters).toMatchObject({
          properties: {
            answer: { anyOf: [{ type: "integer" }, { type: "string" }] },
          },
          required: ["answer"],
        });
        expect(input).not.toContain("functions.exec");
        expect(offered).toEqual([
          "list_mcp_resource_templates",
          "list_mcp_resources",
          "lookup",
          "read_mcp_resource",
          "submit_answer",
        ]);
        const secondRequest = JSON.stringify(requests[1]);
        // Native Codex prefers structuredContent when the server declares outputSchema.
        expect(secondRequest).toContain('\\"value\\":42');
        expect(secondRequest).not.toContain("PRIVATE_COMPONENT_CONTEXT");
        expect(JSON.stringify(requests[2])).toContain("Answer recorded.");
        expect(
          JSON.parse(
            await readFile(path.join(directory, "answer.json"), "utf8"),
          ),
        ).toEqual({ answer: 42 });
      }
    } finally {
      await supervisor.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
