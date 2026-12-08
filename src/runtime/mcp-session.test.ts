import { expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpSession } from "./mcp-session.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { createProcessSupervisor } from "./platform.js";

async function withSession(
  scenario: string,
  check: (session: McpSession) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-mcp-session-"));
  const supervisor = createProcessSupervisor({ stateDirectory: directory });
  let session: McpSession | undefined;
  try {
    await supervisor.recover();
    const fixture = path.join(directory, "fixture.mjs");
    await writeFile(
      fixture,
      `import {createInterface} from 'node:readline';
const replies=[];
const send=(value)=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);
 if(!r.method){replies.push(r);continue;}
 if(r.id===undefined)continue;
 if(r.method==='initialize'){
  if(process.argv[2]==='initialize-error'){send({id:r.id,error:{code:-32001,message:'Initialization rejected',data:{reason:'fixture'}}});continue;}
  send({id:r.id,method:'ping'});
  send({id:'server-unknown',method:'fixture/unsupported'});
  send({method:'notifications/message',params:{level:'info',data:'unchanged'}});
  send({id:r.id,result:{protocolVersion:process.argv[2]==='unsupported-version'?'1900-01-01':'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'},instructions:'Server instructions are retained.',_meta:{requestedVersion:r.params.protocolVersion}}});
 }else if(r.method==='tools/list'){
  send({id:r.id,method:'ping'});
  if(process.argv[2]==='list-error')send({id:r.id,error:{code:-32002,message:'Catalog rejected',data:['page','denied']}});
  else send({id:r.id,result:{tools:[{name:'selected',inputSchema:{type:'object'}}]}});
 }else if(r.method==='tools/call'){
  if(r.params.arguments.fail)send({id:r.id,error:{code:-32602,message:'Original argument error',data:{field:'InvoiceDate',allowed:['DATEPARSE'],nullable:null}}});
  else send({id:r.id,result:{content:[{type:'text',text:'Successful correction'}],structuredContent:{total:42}}});
 }else if(r.method==='fixture/replies')send({id:r.id,result:{replies}});
 else send({id:r.id,result:{}});
}
`,
    );
    session = new McpSession(supervisor, {
      executable: process.execPath,
      args: [fixture, scenario],
      cwd: directory,
      timeoutMs: 15_000,
      processLimit: 4,
    });
    await check(session);
  } finally {
    await session?.close();
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform))(
  "retains initialize instructions and separates colliding server requests from responses",
  async () => {
    await withSession("normal", async (session) => {
      expect(await session.ready).toMatchObject({
        serverInfo: { name: "fixture" },
        instructions: "Server instructions are retained.",
        _meta: { requestedVersion: LATEST_PROTOCOL_VERSION },
      });
      expect(await session.request("tools/list")).toEqual({
        tools: [{ name: "selected", inputSchema: { type: "object" } }],
      });
      expect(await session.request("fixture/replies")).toEqual({
        replies: [
          { jsonrpc: "2.0", id: 1, result: {} },
          {
            jsonrpc: "2.0",
            id: "server-unknown",
            error: { code: -32601, message: "Method not found." },
          },
          { jsonrpc: "2.0", id: 2, result: {} },
        ],
      });
    });
  },
);

it("rejects an unsupported server protocol version rather than silently losing newer capabilities", async () => {
  await withSession("unsupported-version", async (session) => {
    await expect(session.ready).rejects.toThrow("unsupported protocol version");
  });
});

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform))(
  "retains the original tool error and permits a later corrected request",
  async () => {
    await withSession("normal", async (session) => {
      const error = await session
        .request("tools/call", {
          name: "selected",
          arguments: { fail: true },
        })
        .catch((error: unknown) => error);
      expect(error).toMatchObject({
        name: "McpRequestError",
        message: "Original argument error",
        rpcError: {
          code: -32602,
          message: "Original argument error",
          data: {
            field: "InvoiceDate",
            allowed: ["DATEPARSE"],
            nullable: null,
          },
        },
      });
      expect(
        await session.request("tools/call", {
          name: "selected",
          arguments: {},
        }),
      ).toEqual({
        content: [{ type: "text", text: "Successful correction" }],
        structuredContent: { total: 42 },
      });
    });
  },
);

it.skipIf(!["win32", "darwin", "linux"].includes(process.platform)).each([
  {
    scenario: "initialize-error",
    code: -32001,
    message: "Initialization rejected",
    data: { reason: "fixture" },
  },
  {
    scenario: "list-error",
    code: -32002,
    message: "Catalog rejected",
    data: ["page", "denied"],
  },
])(
  "keeps $scenario as a rejected setup request",
  async ({ scenario, code, message, data }) => {
    await withSession(scenario, async (session) => {
      const request =
        scenario === "initialize-error"
          ? session.ready
          : session.request("tools/list");
      await expect(request).rejects.toMatchObject({
        name: "McpRequestError",
        rpcError: { code, message, data },
      });
    });
  },
);
