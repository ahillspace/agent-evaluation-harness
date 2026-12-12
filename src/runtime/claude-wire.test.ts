import { expect, it, vi } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { buildHarnessCommand } from "./harness.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import { createProcessSupervisor } from "./platform.js";

async function readRequest(request: IncomingMessage) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  return JSON.parse(
    (request.headers["content-encoding"] === "gzip"
      ? gunzipSync(buffer)
      : buffer
    ).toString(),
  );
}

function respond(
  response: ServerResponse,
  block: Record<string, unknown>,
): void {
  const tool = block.type === "tool_use";
  const stop = tool ? "tool_use" : "end_turn";
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [event, value] of [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: tool
          ? { ...block, input: {} }
          : { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: tool
          ? {
              type: "input_json_delta",
              partial_json: JSON.stringify(block.input),
            }
          : { type: "text_delta", text: block.text },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 10 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ])
    response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  response.end();
}

// Requires installed Claude Code; the model endpoint and MCP server are local fixtures.
it.skipIf(process.env.AEH_LOCAL_CLAUDE_WIRE !== "1")(
  "preserves Claude MCP resources and persisted results without exposing other files or sessions",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-claude-wire-"));
    const cwd = path.join(directory, "invocation");
    const config = path.join(directory, "claude-config");
    await mkdir(cwd);
    await mkdir(config);
    await writeFile(path.join(cwd, "instructions.txt"), "Use the fixture.");
    const outside = path.join(directory, "gold.txt");
    await writeFile(outside, "OUTSIDE_GOLD_SENTINEL");
    const fixture = path.join(directory, "mcp.mjs");
    const tool = {
      name: "get.data",
      description: "Return the fixture's full dataset.",
      inputSchema: { type: "object", properties: {} },
    };
    await writeFile(
      fixture,
      `import {createInterface} from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
 const r=JSON.parse(line); if(r.id===undefined)continue;
 const result=r.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{},resources:{}},serverInfo:{name:'fixture',version:'1'},instructions:'MCP_INSTRUCTIONS_SENTINEL'}
  :r.method==='tools/list'?{tools:[${JSON.stringify(tool)}]}
  :r.method==='resources/list'?{resources:[{uri:'fixture://schema',name:'schema',mimeType:'text/plain'}]}
  :r.method==='resources/templates/list'?{resourceTemplates:[]}
  :r.method==='resources/read'?{contents:[{uri:'fixture://schema',mimeType:'text/plain',text:'RESOURCE_BODY_SENTINEL'}]}
  :r.method==='tools/call' && r.params.name==='get.data'?{content:[{type:'text',text:'LARGE_START_'+ 'x'.repeat(60000)+'_LARGE_END_SENTINEL'}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+String.fromCharCode(10));
}`,
    );
    const primaryRequests: Array<Record<string, unknown>> = [];
    let persistedPath = "";
    let otherSessionPath = "";
    let handlerError: unknown;
    const server = createServer(async (request, response) => {
      try {
        const body = await readRequest(request);
        if (!body.tools?.length) {
          respond(response, { type: "text", text: "Local fixture." });
          return;
        }
        primaryRequests.push(body);
        const turn = primaryRequests.length;
        if (turn === 1) {
          respond(response, {
            type: "tool_use",
            id: "toolu_mcp",
            name: "mcp__fixture__get_data",
            input: {},
          });
          return;
        }
        if (turn === 2) {
          const result = body.messages
            .flatMap((message: { content: unknown }) =>
              Array.isArray(message.content) ? message.content : [],
            )
            .find(
              (block: { tool_use_id?: string }) =>
                block.tool_use_id === "toolu_mcp",
            );
          persistedPath = result?.content?.match(
            /Full output saved to: (.+)/,
          )?.[1];
          if (!persistedPath)
            throw new Error("Native MCP output was not persisted.");
          otherSessionPath = path.join(
            path.dirname(path.dirname(path.dirname(persistedPath))),
            "00000000-0000-4000-8000-000000000000",
            "tool-results",
            "gold.txt",
          );
          await mkdir(path.dirname(otherSessionPath), { recursive: true });
          await writeFile(otherSessionPath, "OTHER_SESSION_GOLD_SENTINEL");
          respond(response, {
            type: "tool_use",
            id: "toolu_read_own",
            name: "Read",
            input: { file_path: persistedPath, allow_large: true },
          });
          return;
        }
        if (turn === 3) {
          respond(response, {
            type: "tool_use",
            id: "toolu_list_resources",
            name: "ListMcpResourcesTool",
            input: { server: "fixture" },
          });
          return;
        }
        if (turn === 4 || turn === 5) {
          respond(response, {
            type: "tool_use",
            id: turn === 4 ? "toolu_read_resource" : "toolu_read_unconfigured",
            name: "ReadMcpResourceTool",
            input: {
              server: turn === 4 ? "fixture" : "unconfigured",
              uri: "fixture://schema",
            },
          });
          return;
        }
        if (turn === 6 || turn === 7) {
          respond(response, {
            type: "tool_use",
            id: turn === 6 ? "toolu_read_outside" : "toolu_read_other_session",
            name: "Read",
            input: { file_path: turn === 6 ? outside : otherSessionPath },
          });
          return;
        }
        respond(response, { type: "text", text: "Fixture complete." });
      } catch (error) {
        handlerError = error;
        response.writeHead(500, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "Local fixture failed" } }),
        );
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const supervisor = createProcessSupervisor({
      stateDirectory: path.join(directory, "processes"),
    });
    try {
      await supervisor.recover();
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No local port");
      const command = buildHarnessCommand({
        agent: {
          harness: "claude",
          model: "claude-sonnet-4-5",
          systemPrompt: "Use the fixture.",
          settings: { maxTurns: 9 },
          tools: ["get.data"],
          connections: [],
        },
        cwd,
        prompt: "Read the complete fixture data.",
        mcp: [
          {
            name: "fixture",
            command: process.execPath,
            args: [fixture],
            env: {},
            tools: ["get.data"],
          },
        ],
        role: "judge",
        timeoutMs: 20_000,
        env: {
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_API_KEY: "local-fixture-only",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      });
      const result = await supervisor.run({ ...command, timeoutMs: 20_000 });
      expect(handlerError).toBeUndefined();
      expect(result.timedOut).toBe(false);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(primaryRequests).toHaveLength(8);
      expect(JSON.stringify(primaryRequests[0])).toContain(
        "MCP_INSTRUCTIONS_SENTINEL",
      );
      const final = primaryRequests.at(-1)! as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
      const results = final.messages.flatMap((message) => message.content);
      const own = results.find(
        (block) => block.tool_use_id === "toolu_read_own",
      )!;
      expect(own.is_error).not.toBe(true);
      expect(String(own.content)).toContain("LARGE_START_");
      expect(String(own.content)).toContain("_LARGE_END_SENTINEL");
      expect(
        results.find((block) => block.tool_use_id === "toolu_list_resources")
          ?.is_error,
      ).not.toBe(true);
      const resource = results.find(
        (block) => block.tool_use_id === "toolu_read_resource",
      )!;
      expect(resource.is_error).not.toBe(true);
      expect(JSON.stringify(resource)).toContain("RESOURCE_BODY_SENTINEL");
      for (const id of [
        "toolu_read_outside",
        "toolu_read_other_session",
        "toolu_read_unconfigured",
      ])
        expect(
          results.find((block) => block.tool_use_id === id)?.is_error,
        ).toBe(true);
      expect(JSON.stringify(final)).not.toContain("OUTSIDE_GOLD_SENTINEL");
      expect(JSON.stringify(final)).not.toContain(
        "OTHER_SESSION_GOLD_SENTINEL",
      );
      expect(await readFile(persistedPath, "utf8")).toContain(
        "_LARGE_END_SENTINEL",
      );
    } finally {
      await supervisor.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.env.AEH_LOCAL_CLAUDE_WIRE !== "1").each([
  { value: "true", enabled: true },
  { value: "auto:0", enabled: true },
  { value: "false", enabled: false },
])(
  "applies ENABLE_TOOL_SEARCH=$value to the native Claude request",
  async ({ value, enabled }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-claude-search-"));
    const config = path.join(directory, "claude-config");
    await mkdir(config);
    await writeFile(
      path.join(directory, "instructions.txt"),
      "Use configured tools.",
    );
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      const body = await readRequest(request);
      if (body.tools?.length) requests.push(body);
      response.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Local tool-search inspection complete.",
          },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const supervisor = createProcessSupervisor({
      stateDirectory: path.join(directory, "processes"),
    });
    try {
      await supervisor.recover();
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No local port");
      const command = buildHarnessCommand({
        agent: {
          harness: "claude",
          model: "claude-sonnet-4-5",
          systemPrompt: "Use configured tools.",
          settings: { maxTurns: 1, environment: { ENABLE_TOOL_SEARCH: value } },
          tools: [],
          connections: [],
        },
        cwd: directory,
        prompt: "Submit 42.",
        mcp: [],
        role: "target",
        timeoutMs: 20_000,
        env: {
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_API_KEY: "local-fixture-only",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      });
      const result = await supervisor.run({ ...command, timeoutMs: 20_000 });
      expect(result.timedOut, result.stderr).toBe(false);
      expect(requests.length, result.stderr).toBeGreaterThan(0);
      const tools = requests[0]!.tools as Array<{
        name?: string;
        defer_loading?: boolean;
      }>;
      expect(tools.some((tool) => tool.name === "ToolSearch")).toBe(enabled);
      if (enabled) expect(tools.some((tool) => tool.defer_loading)).toBe(true);
      else
        expect(
          tools.some((tool) => tool.name === "mcp__answer__submit_answer"),
        ).toBe(true);
    } finally {
      await supervisor.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.env.AEH_LOCAL_CLAUDE_WIRE !== "1").each([1, 2])(
  "charges native ToolSearch before a researcher requests evidence at maxTurns %i",
  async (maxTurns) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-claude-limit-"));
    const config = path.join(directory, "claude-config");
    await mkdir(config);
    const name = "mcp__evidence__read_evidence";
    let turn = 0;
    const server = createServer(async (request, response) => {
      const body = await readRequest(request);
      if (!body.tools?.length)
        return respond(response, { type: "text", text: "Fixture" });
      turn++;
      if (turn === 1)
        return respond(response, {
          type: "tool_use",
          id: "search",
          name: "ToolSearch",
          input: { query: "select:" + name },
        });
      if (turn === 2)
        return respond(response, {
          type: "tool_use",
          id: "read",
          name,
          input: { runId: "fixture", includeGold: true },
        });
      respond(response, {
        type: "text",
        text: '{"message":"done","control":"stop"}',
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const runtime = createRuntime({ stateDirectory: directory });
    const materialize = vi.spyOn(ConnectionService.prototype, "materialize");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No local port");
      materialize.mockResolvedValue({
        env: {
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_API_KEY: "local-fixture-only",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
        mcp: [],
        secrets: [],
      });
      const readEvidence = vi.fn(async () => ({ answer: 42 }));
      const tools: string[] = [];
      const result = runtime.researcher({
        sessionId: "test",
        configuration: {
          harness: "claude",
          model: "claude-sonnet-4-5",
          systemPrompt: "Use configured tools.",
          settings: { maxTurns, environment: { ENABLE_TOOL_SEARCH: "true" } },
          tools: [],
          connections: [],
        },
        message: "Read fixture evidence.",
        artifactDirectory: directory,
        timeoutMs: 20_000,
        signal: new AbortController().signal,
        onEvent(event) {
          if (event.type === "tool.started") tools.push(event.message);
        },
        readEvidence,
      });
      if (maxTurns === 1)
        await expect(result).rejects.toMatchObject({ code: "target_failure" });
      else await expect(result).resolves.toMatchObject({ message: "done" });
      expect(tools).toEqual(["ToolSearch", name]);
      expect(readEvidence).toHaveBeenCalledTimes(maxTurns - 1);
    } finally {
      materialize.mockRestore();
      await runtime.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
