import { expect, it } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { buildHarnessCommand } from "./harness.js";
import { createProcessSupervisor } from "./platform.js";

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
      name: "get_data",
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
  :r.method==='tools/call'?{content:[{type:'text',text:'LARGE_START_'+ 'x'.repeat(60000)+'_LARGE_END_SENTINEL'}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+String.fromCharCode(10));
}`,
    );
    const primaryRequests: Array<Record<string, unknown>> = [];
    let persistedPath = "";
    let otherSessionPath = "";
    let handlerError: unknown;
    const server = createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        const body = JSON.parse(
          (request.headers["content-encoding"] === "gzip"
            ? gunzipSync(buffer)
            : buffer
          ).toString(),
        );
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
          tools: ["get_data"],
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
            tools: ["get_data"],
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
