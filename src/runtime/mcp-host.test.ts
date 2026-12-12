import { expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { helperCommand } from "./harness.js";
import { createProcessSupervisor } from "./platform.js";
import type { AnswerFormat, Json } from "../contracts.js";

const comparisonTimeout = 15_000;
const defaultProcessTimeout = 120_000;
const cleanupBudget = 5_000;

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform)).each([
  { name: "selected tools", tools: ["selected"] },
  { name: "wildcard tools", tools: [] },
])(
  "preserves direct MCP information and colliding server requests while enforcing $name",
  async ({ tools }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-mcp-proxy-"));
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    const metadata = {
      name: "selected",
      title: "Selected tool title",
      description: "Complete selected tool documentation.",
      inputSchema: {
        type: "object",
        properties: {
          value: { anyOf: [{ type: "string" }, { type: "number" }] },
        },
      },
      outputSchema: {
        type: "object",
        properties: { total: { type: "number" } },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { provider: "metadata" },
    };
    const requests = [
      { id: 1, method: "initialize", params: {} },
      { id: "page-1", method: "tools/list" },
      { id: "page-2", method: "tools/list", params: { cursor: "second" } },
      { id: "page-error", method: "tools/list", params: { cursor: "error" } },
      {
        id: 5,
        method: "tools/call",
        params: { name: "unselected", arguments: {} },
      },
      { method: "tools/call", params: { name: "unselected", arguments: {} } },
      {
        id: 6,
        method: "tools/call",
        params: { name: "selected", arguments: {} },
      },
      {
        id: 7,
        method: "tools/call",
        params: { name: "selected", arguments: { fail: true } },
      },
      {
        id: 8,
        method: "tools/call",
        params: { name: "selected", arguments: { protocolFail: true } },
      },
      { id: 9, method: "fixture/unknown", params: { unchanged: true } },
    ].map((request) => ({ jsonrpc: "2.0", ...request }));
    try {
      await supervisor.recover();
      const fixture = path.join(directory, "fixture.mjs");
      await writeFile(
        fixture,
        `import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const selected=${JSON.stringify(metadata)};
const lines=createInterface({input:process.stdin});
for await(const line of lines){
 const r=JSON.parse(line); appendFileSync(process.argv[2], line+'\\n');
 if(r.id===undefined) continue;
 let result;
 if(r.method==='initialize') result={protocolVersion:'2024-11-05',capabilities:{tools:{listChanged:true}},serverInfo:{name:'fixture',version:'1'},instructions:'Server instructions remain available.'};
 else if(r.method==='tools/list'){
  console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,method:'ping'}));
  if(r.params?.cursor==='error'){console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32000,message:'Catalog error',data:{detail:'unchanged'}}}));continue;}
  result=r.params?.cursor==='second'?{tools:[selected,{name:'unselected'}],_meta:{page:2}}:{tools:[{name:'unselected'}],nextCursor:'second',_meta:{page:1}};
 }else if(r.method==='tools/call'){
  if(r.params.arguments.protocolFail){console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32602,message:'Original protocol error',data:{detail:'unchanged'}}}));continue;}
  result={content:[{type:'text',text:r.params.arguments.fail?'Original tool error':'x'.repeat(2100000)},{type:'image',mimeType:'image/png',data:'aGVsbG8='},{type:'resource_link',uri:'https://example.invalid/resource',name:'Resource'},{type:'resource',resource:{uri:'memo://fixture',mimeType:'text/plain',text:'Embedded resource'}}],structuredContent:{total:42},isError:Boolean(r.params.arguments.fail),_meta:{provider:'result'},futureResult:{retained:true}};
 }else result={echo:r.params};
 console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
}
`,
      );
      const input =
        requests.map((request) => JSON.stringify(request)).join("\n") + "\n";
      const execute = async (bridge: boolean) => {
        const log = path.join(
          directory,
          bridge ? "bridge.jsonl" : "direct.jsonl",
        );
        const args = [fixture, log];
        const helper = helperCommand("connection", "AEH_TEST_BINDING");
        const result = await supervisor.run({
          executable: bridge ? helper.command : process.execPath,
          args: bridge ? helper.args : args,
          cwd: directory,
          env: bridge
            ? {
                AEH_TEST_BINDING: JSON.stringify({
                  command: process.execPath,
                  args,
                  env: {},
                  tools,
                }),
              }
            : {},
          processLimit: 4,
          timeoutMs: comparisonTimeout,
          maxOutputBytes: 10_000_000,
          input,
        });
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.timedOut).toBe(false);
        expect(result.outputLimited).toBe(false);
        const messages = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        return {
          messages,
          responses: new Map(messages.map((value) => [value.id, value])),
          received: (await readFile(log, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        };
      };
      const direct = await execute(false);
      const bridge = await execute(true);
      expect(bridge.messages.filter((message) => message.method)).toEqual(
        direct.messages.filter((message) => message.method),
      );
      for (const id of [1, 6, 7, 8, 9, "page-error"])
        expect(bridge.responses.get(id)).toEqual(direct.responses.get(id));
      expect(bridge.responses.get(6).result.content[0].text).toHaveLength(
        2_100_000,
      );
      if (tools.length) {
        expect(bridge.responses.get("page-1").result).toEqual({
          tools: [],
          nextCursor: "second",
          _meta: { page: 1 },
        });
        expect(bridge.responses.get("page-2").result).toEqual({
          tools: [metadata],
          _meta: { page: 2 },
        });
        expect(bridge.responses.get(5).error).toMatchObject({ code: -32602 });
        expect(
          bridge.received.some(
            (request) => request.params?.name === "unselected",
          ),
        ).toBe(false);
      } else {
        expect(bridge.responses).toEqual(direct.responses);
        expect(bridge.received).toEqual(direct.received);
      }
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  2 * (comparisonTimeout + cleanupBudget),
);

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform)).each([
  {
    name: "positive decimal exponent",
    format: { type: "scalar", valueType: "decimal", nullable: false },
    invalid: "1e1001",
    valid: "1e1000",
  },
  {
    name: "negative decimal exponent",
    format: { type: "scalar", valueType: "decimal", nullable: false },
    invalid: "1e-1001",
    valid: "1e-1000",
  },
  {
    name: "scalar",
    format: { type: "scalar", valueType: "string", nullable: true },
    invalid: ["A"],
    valid: "A",
  },
  {
    name: "empty collection",
    format: { type: "list", itemType: "json", nullable: true },
    invalid: "",
    valid: [],
  },
  {
    name: "nonempty collection",
    format: { type: "list", itemType: "json", nullable: true },
    invalid: "",
    valid: ["A"],
  },
] satisfies Array<{
  name: string;
  format: AnswerFormat;
  invalid: Json;
  valid: Json;
}>)(
  "validates the public $name format through the real submission protocol",
  async ({ format, invalid, valid }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-public-format-"));
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    try {
      await supervisor.recover();
      const answerFile = path.join(directory, "answer.json");
      const formatFile = path.join(directory, "format.json");
      await writeFile(formatFile, JSON.stringify(format));
      const command = helperCommand("answer", answerFile, formatFile);
      const requests = [
        { id: 1, method: "tools/list" },
        {
          id: 2,
          method: "tools/call",
          params: { name: "submit_answer", arguments: { answer: invalid } },
        },
        {
          id: 3,
          method: "tools/call",
          params: { name: "submit_answer", arguments: { answer: valid } },
        },
      ];
      const result = await supervisor.run({
        executable: command.command,
        args: command.args,
        cwd: directory,
        processLimit: 4,
        input:
          requests
            .map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }))
            .join("\n") + "\n",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.timedOut).toBe(false);
      const responses = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(responses[1].result.isError).toBe(true);
      expect(responses[1].result.content[0].text).toContain(
        "No answer was recorded",
      );
      expect(responses[2].result.isError).not.toBe(true);
      expect(JSON.parse(await readFile(answerFile, "utf8"))).toEqual({
        answer: valid,
      });
      const advertised =
        responses[0].result.tools[0].inputSchema.properties.answer;
      expect(JSON.stringify(advertised)).not.toContain('"const"');
      expect(JSON.stringify(advertised)).not.toContain('"enum"');
      if (format.type === "list") {
        expect(advertised.type).toBe("array");
        expect(advertised.minItems ?? 0).toBe(0);
        expect(advertised.maxItems).toBeGreaterThan(0);
      }
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  defaultProcessTimeout + cleanupBudget,
);

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform))(
  "serves a real typed answer MCP protocol in an isolated working directory",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-answer-test-"));
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    try {
      await supervisor.recover();
      const answerFile = path.join(directory, "answer.json");
      const command = helperCommand("answer", answerFile);
      const requests = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "submit_answer",
            arguments: { answer: { count: 42 } },
          },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "submit_answer", arguments: { answer: "overwrite" } },
        },
      ];
      const result = await supervisor.run({
        executable: command.command,
        args: command.args,
        cwd: directory,
        processLimit: 4,
        input:
          requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.timedOut).toBe(false);
      const responses = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(responses[1].result.tools[0].name).toBe("submit_answer");
      expect(responses[3].result.isError).toBe(true);
      expect(responses[3].result.content[0].text).toContain("already recorded");
      expect(JSON.parse(await readFile(answerFile, "utf8"))).toEqual({
        answer: { count: 42 },
      });
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  defaultProcessTimeout + cleanupBudget,
);
it.skipIf(!["win32", "darwin", "linux"].includes(process.platform))(
  "advertises the public row schema and permits correction before recording one answer",
  async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "aeh-answer-format-test-"),
    );
    const supervisor = createProcessSupervisor({ stateDirectory: directory });
    try {
      await supervisor.recover();
      const answerFile = path.join(directory, "answer.json");
      const formatFile = path.join(directory, "answer-format.json");
      await writeFile(
        formatFile,
        JSON.stringify({
          type: "table",
          columns: [
            { name: "billing_country", type: "string", nullable: false },
            { name: "COUNT(*)", type: "integer", nullable: false },
          ],
        }),
      );
      const command = helperCommand("answer", answerFile, formatFile);
      const corrected = [{ billing_country: "Example", "COUNT(*)": 42 }];
      const messages = [
        { id: 1, method: "tools/list" },
        {
          id: 2,
          method: "tools/call",
          params: {
            name: "submit_answer",
            arguments: { answer: [{ country: "Example", count: 42 }] },
          },
        },
        {
          id: 3,
          method: "tools/call",
          params: { name: "submit_answer", arguments: { answer: corrected } },
        },
        {
          id: 4,
          method: "tools/call",
          params: { name: "submit_answer", arguments: { answer: [] } },
        },
        {
          id: 5,
          method: "tools/call",
          params: {
            name: "submit_answer",
            arguments: { answer: [{ wrong: 1 }] },
          },
        },
      ];
      const result = await supervisor.run({
        executable: command.command,
        args: command.args,
        cwd: directory,
        processLimit: 4,
        input:
          messages
            .map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }))
            .join("\n") + "\n",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.timedOut).toBe(false);
      const responses = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        responses[0].result.tools[0].inputSchema.properties.answer,
      ).toMatchObject({
        type: "array",
        items: {
          type: "object",
          required: ["billing_country", "COUNT(*)"],
          additionalProperties: false,
        },
      });
      expect(JSON.stringify(responses[0])).not.toContain("Example");
      expect(responses[1].result.isError).toBe(true);
      expect(responses[1].result.content[0].text).toContain("billing_country");
      expect(responses[2].result.isError).not.toBe(true);
      expect(responses[3].result.isError).toBe(true);
      for (const response of responses.slice(3)) {
        expect(response.result.isError).toBe(true);
        expect(response.result.content[0].text).toContain("already recorded");
        expect(response.result.content[0].text).toContain("cannot be changed");
        expect(response.result.content[0].text).not.toContain(
          "No answer was recorded",
        );
        expect(response.result.content[0].text).not.toContain(
          "Correct the answer",
        );
      }
      expect(responses).toHaveLength(5);
      expect(JSON.parse(await readFile(answerFile, "utf8"))).toEqual({
        answer: corrected,
      });
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  defaultProcessTimeout + cleanupBudget,
);
