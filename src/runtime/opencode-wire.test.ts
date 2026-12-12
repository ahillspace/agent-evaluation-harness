import { expect, it } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessCommand } from "./harness.js";
import { inheritedEnvironment } from "./commands.js";
import {
  openCodeConversationExists,
  writeOpenCodeInstructions,
} from "./opencode.js";
import type { ProcessSpec } from "./process-supervisor.js";

// Requires installed OpenCode V2; every model request goes to this loopback fixture.
it.skipIf(process.env.AEH_LOCAL_OPENCODE_MCP_WIRE !== "1")(
  "gives OpenCode the same schemas, instructions, results and resource contents as direct MCP",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "aeh-opencode-parity-"));
    const schema = {
      type: "object",
      properties: {
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              mode: { type: "string", enum: ["exact", "prefix"] },
              value: { type: "string" },
            },
            required: ["mode", "value"],
            additionalProperties: false,
          },
        },
      },
      required: ["filters"],
      additionalProperties: false,
    };
    const tool = {
      name: "read.data",
      description: "MCP_PARITY_DESCRIPTION",
      inputSchema: schema,
      outputSchema: {
        type: "object",
        properties: { total: { type: "integer" } },
      },
      annotations: { readOnlyHint: true },
    };
    const fixturePath = path.join(root, "fixture.json");
    await writeFile(
      fixturePath,
      JSON.stringify({
        tools: [tool, { ...tool, name: "fail" }, { ...tool, name: "blocked" }],
        result: {
          content: [
            {
              type: "text",
              text:
                "MCP_PARITY_TEXT_RESULT\n" +
                "fixture line\n".repeat(6000) +
                "MCP_PARITY_LARGE_END_MARKER",
            },
            {
              type: "image",
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
            },
            {
              type: "resource",
              resource: {
                uri: "fixture://embedded",
                mimeType: "text/plain",
                text: "MCP_PARITY_EMBEDDED_RESOURCE",
              },
            },
          ],
          structuredContent: { total: 42 },
          isError: false,
        },
      }),
    );
    const captures: Record<string, unknown[]> = {};
    try {
      for (const mode of ["direct", "bridged"]) {
        const cwd = path.join(root, mode);
        await mkdir(cwd);
        const systemPrompt =
          "  \tConfigured fixture. Literal {env:AEH_FIXTURE_MARKER} and {file:./missing.txt}.\r\n  ";
        await writeOpenCodeInstructions(cwd, systemPrompt);
        const requests: Array<Record<string, unknown>> = [];
        const server = createServer(async (request, response) => {
          let text = "";
          for await (const chunk of request) text += chunk;
          requests.push(JSON.parse(text));
          const calls = [
            ["fixture_read_data", { filters: [{ mode: "exact", value: "x" }] }],
            ["fixture_fail", { filters: [] }],
            [
              "opencode_read_mcp_resource",
              { server: "fixture", uri: "fixture://docs" },
            ],
            ["answer_submit_answer", { answer: 42 }],
          ] as const;
          const call = calls[requests.length - 1];
          response.writeHead(200, { "content-type": "text/event-stream" });
          const emit = (type: string, value: Record<string, unknown>) =>
            response.write(
              `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
            );
          emit("message_start", {
            message: {
              id: `msg_${requests.length}`,
              type: "message",
              role: "assistant",
              content: [],
              model: "claude-sonnet-4-5",
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          });
          emit("content_block_start", {
            index: 0,
            content_block: call
              ? {
                  type: "tool_use",
                  id: `call_${requests.length}`,
                  name: call[0],
                  input: {},
                }
              : { type: "text", text: "" },
          });
          emit("content_block_delta", {
            index: 0,
            delta: call
              ? {
                  type: "input_json_delta",
                  partial_json: JSON.stringify(call[1]),
                }
              : { type: "text_delta", text: "Completed." },
          });
          emit("content_block_stop", { index: 0 });
          emit("message_delta", {
            delta: {
              stop_reason: call ? "tool_use" : "end_turn",
              stop_sequence: null,
            },
            usage: { output_tokens: 3 },
          });
          emit("message_stop", {});
          response.end();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        try {
          const address = server.address();
          if (!address || typeof address === "string")
            throw new Error("No fixture port");
          const fixture = {
            name: "fixture",
            command: process.execPath,
            args: [
              fileURLToPath(
                new URL("./fixtures/opencode-parity-mcp.mjs", import.meta.url),
              ),
              fixturePath,
              path.join(cwd, "exchanges.jsonl"),
            ],
            env: {},
            tools: [tool.name, "fail"],
          };
          const command = buildHarnessCommand({
            agent: {
              harness: "opencode",
              model: "anthropic/claude-sonnet-4-5",
              systemPrompt,
              tools: fixture.tools,
              connections: [],
              settings: { maxTurns: 4, temperature: 0.2, maxOutputTokens: 37 },
            },
            cwd,
            prompt: "Read the fixture and submit the result.",
            mcp: [fixture],
            role: "target",
            timeoutMs: 30_000,
            env: {
              ANTHROPIC_API_KEY: "local-fixture-key",
              ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
              OPENCODE_DISABLE_MODELS_FETCH: "true",
              AEH_FIXTURE_MARKER: "synthetic-marker",
              XDG_DATA_HOME: path.join(cwd, "data"),
              XDG_STATE_HOME: path.join(cwd, "state"),
              XDG_CACHE_HOME: path.join(cwd, "cache"),
            },
          });
          const config = JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!);
          config.providers.anthropic.models = {
            "claude-sonnet-4-5": {
              modelID: "claude-sonnet-4-5",
              name: "Local fixture",
              limit: { context: 200_000, output: 4096 },
            },
          };
          if (mode === "direct")
            config.mcp.servers.fixture.command = [
              fixture.command,
              ...fixture.args,
            ];
          command.env!.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
          const child = spawn(command.executable, command.args, {
            cwd,
            env: { ...inheritedEnvironment(), ...command.env },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let diagnostics = "";
          child.stdout.on("data", (chunk) => {
            diagnostics += chunk;
          });
          child.stderr.on("data", (chunk) => {
            diagnostics += chunk;
          });
          child.stdin.end(command.input);
          const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
          const code = await new Promise((resolve) =>
            child.once("close", resolve),
          );
          clearTimeout(timer);
          expect(code, diagnostics).toBe(0);
          expect(
            JSON.parse(await readFile(path.join(cwd, "answer.json"), "utf8")),
          ).toEqual({ answer: 42 });
          expect(requests).toHaveLength(5);
          const first = requests[0]!;
          expect(first).toMatchObject({ max_tokens: 37, temperature: 0.2 });
          const tools = first.tools as Array<Record<string, unknown>>;
          expect(
            tools.find((value) => value.name === "fixture_read_data"),
          ).toMatchObject({ input_schema: schema });
          expect(tools.some((value) => value.name === "fixture_blocked")).toBe(
            mode === "direct",
          );
          expect(JSON.stringify(first.system)).toContain(
            "MCP_PARITY_SERVER_INSTRUCTIONS",
          );
          expect(first.system).toContainEqual(
            expect.objectContaining({ text: systemPrompt }),
          );
          if (mode === "bridged") {
            const events = diagnostics.split(/\r?\n/).flatMap((line) => {
              try {
                return [JSON.parse(line)];
              } catch {
                return [];
              }
            });
            const conversationId = events.find(
              (event) => typeof event.sessionID === "string",
            )?.sessionID;
            expect(conversationId).toBeTruthy();
            const before = await readFile(
              path.join(cwd, "exchanges.jsonl"),
              "utf8",
            );
            expect(before).toContain('"name":"read.data"');
            const supervisor = {
              async run(specification: ProcessSpec) {
                const child = spawn(
                  specification.executable,
                  specification.args,
                  {
                    cwd: specification.cwd,
                    env: {
                      ...inheritedEnvironment(),
                      ...specification.env,
                    },
                    stdio: ["pipe", "pipe", "pipe"],
                  },
                );
                let stdout = "",
                  stderr = "";
                child.stdout.on("data", (chunk) => {
                  stdout += chunk;
                });
                child.stderr.on("data", (chunk) => {
                  stderr += chunk;
                });
                child.stdin.end();
                let timedOut = false;
                const timer = setTimeout(() => {
                  timedOut = true;
                  child.kill("SIGKILL");
                }, specification.timeoutMs);
                const exitCode = await new Promise<number | null>((resolve) =>
                  child.once("close", resolve),
                );
                clearTimeout(timer);
                return {
                  exitCode,
                  stdout,
                  stderr,
                  timedOut,
                  interrupted: false,
                  outputLimited: false,
                  durationMs: 1,
                };
              },
            };
            for (const [id, exists] of [
              [conversationId, true],
              ["ses_00000000000000000000000000", false],
            ] as const)
              expect(
                await openCodeConversationExists({
                  supervisor,
                  command,
                  conversationId: id,
                  signal: new AbortController().signal,
                  timeoutMs: 30_000,
                }),
              ).toBe(exists);
            expect(requests).toHaveLength(5);
            expect(
              await readFile(path.join(cwd, "exchanges.jsonl"), "utf8"),
            ).toBe(before);
          }
          captures[mode] = requests.map((value) => value.messages);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
      expect(captures.bridged).toEqual(captures.direct);
      const history = JSON.stringify(captures.bridged);
      expect(history).toContain("MCP_PARITY_TEXT_RESULT");
      expect(history).toContain("MCP_PARITY_LARGE_END_MARKER");
      expect(history).toContain("MCP_PARITY_EMBEDDED_RESOURCE");
      expect(history).toContain("MCP_PARITY_TOOL_ERROR");
      expect(history).toContain("MCP_PARITY_RESOURCE_CONTENT");
      expect(history).toContain('"type":"image"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  75_000,
);
