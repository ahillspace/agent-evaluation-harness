import { expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { helperCommand } from "./harness.js";
import { createProcessSupervisor } from "./platform.js";
import { McpSession } from "./mcp-session.js";

const descriptor = {
  executable: process.execPath,
  cwd: process.cwd(),
  args: [],
};

it.each(["cancelled", "launch failed", "cleanup_failed"])(
  "distinguishes %s from unresolved MCP cleanup",
  async (reason) => {
    const error = Object.assign(new Error(reason), { code: reason });
    const client = new McpSession(
      {
        run: async () => {
          throw error;
        },
      },
      descriptor,
    );
    await expect(client.ready).rejects.toBe(error);
    if (reason === "cleanup_failed")
      await expect(client.close()).rejects.toBe(error);
    else await expect(client.close()).resolves.toBeUndefined();
  },
);

it.each(["output_limit", "timeout"])(
  "retains MCP %s termination",
  async (code) => {
    const client = new McpSession(
      {
        run: async () => ({
          timedOut: code === "timeout",
          outputLimited: code === "output_limit",
          interrupted: false,
          stdout: "",
          stderr: "",
          durationMs: 1,
          exitCode: null,
        }),
      },
      descriptor,
    );
    await expect(client.ready).rejects.toMatchObject({ code });
    await client.close();
  },
);

it("does not report a prior cleanup failure as resources owned by a refused bridge", async () => {
  const error = Object.assign(new Error("Admission closed"), {
    code: "cleanup_failed",
    beforeAdmission: true,
  });
  const client = new McpSession(
    {
      run: async () => {
        throw error;
      },
    },
    descriptor,
  );
  await expect(client.ready).rejects.toBe(error);
  await expect(client.close()).resolves.toBeUndefined();
});

async function withHost(
  check: (
    dir: string,
    run: (
      mode: string,
      args: string[],
      input: string[],
      env?: Record<string, string>,
    ) => Promise<string[]>,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "aeh-mcp-boundary-"));
  const supervisor = createProcessSupervisor({ stateDirectory: dir });
  try {
    await supervisor.recover();
    await check(dir, async (mode, args, input, env) => {
      const helper = helperCommand(mode, ...args);
      const result = await supervisor.run({
        executable: helper.command,
        args: helper.args,
        env,
        cwd: dir,
        input: input.join("\n") + "\n",
        timeoutMs: 20_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout.trim().split("\n");
    });
  } finally {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  }
}
function call(id: number | bigint, name: string, args: unknown) {
  const params = JSON.stringify({ name, arguments: args });
  return `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":${params}}`;
}
const large = "a".repeat(2_000_001);

it("journals malformed argument envelopes, rejects numeric overflow and allows a large correction", async () => {
  await withHost(async (dir, run) => {
    const file = path.join(dir, "answer.json");
    const lines = await run(
      "answer",
      [file],
      [
        call(1, "submit_answer", { answer: "1e400" }).replace(
          '"1e400"',
          "1e400",
        ),
        call(2, "submit_answer", { value: 123 }),
        call(3, "submit_answer", { answer: large }),
        call(4, "submit_answer", { answer: null }),
      ],
    );
    const replies = lines.map((line) => JSON.parse(line));
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    for (const reply of replies.slice(0, 2))
      expect(reply.result.content[0].text).toMatch(/No answer was recorded/);
    expect(replies[3].result.content[0].text).toMatch(/already recorded/);
    expect(
      JSON.parse(await readFile(file + ".rejection.json", "utf8")).error,
    ).toMatch(/exactly one answer/);
    expect(JSON.parse(await readFile(file, "utf8")).answer.length).toBe(
      large.length,
    );
  });
}, 30_000);

it("keeps an exact selected catalog after diagnostics and continues after large calls", async () => {
  await withHost(async (dir, run) => {
    const fixture = path.join(dir, "fixture.mjs");
    await writeFile(
      fixture,
      `import {createInterface} from "node:readline";
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);
 if(r.method==="tools/list"){
  console.log(JSON.stringify({id:r.id,error:"diagnostic"}))
  console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{tools:[{name:"lookup",inputSchema:{type:"object",maximum:JSON.rawJSON("9223372036854775807")}},{name:"hidden"}]}}))
 } else console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{size:r.params?.arguments.value.length}}))
}`,
    );
    const lines = await run(
      "connection",
      ["BINDING"],
      [
        '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
        call(2, "lookup", { value: large }),
        call(9223372036854775807n, "lookup", { value: "é".repeat(8_100_000) }),
        call(9007199254740993n, "hidden", {}),
        call(9007199254740995n, "lookup", {}),
        '{"jsonrpc":"2.0","id":4,"method":"ping"}',
      ],
      {
        AEH_TOOL_BUDGET: JSON.stringify({ directory: dir, maxTurns: 1 }),
        BINDING: JSON.stringify({
          command: process.execPath,
          args: [fixture],
          tools: ["lookup"],
          env: {},
        }),
      },
    );
    const catalog = lines.find((line) => line.includes('"tools"'))!;
    expect(catalog).toContain("9223372036854775807");
    expect(catalog).not.toContain("hidden");
    const replies = new Map(
      lines.map((line) => {
        const r = JSON.parse(line);
        return [r.id, r];
      }),
    );
    expect(replies.get(2).result.size).toBe(large.length);
    expect(
      lines.find((line) => line.includes('"id":9223372036854775807')),
    ).toMatch(/size limit/i);
    expect(
      lines.find((line) => line.includes('"id":9007199254740993')),
    ).toMatch(/not enabled/i);
    expect(
      lines.find((line) => line.includes('"id":9007199254740995')),
    ).toMatch(/tool call limit/i);
    expect(replies.get(4).result).toEqual({});
  });
}, 30_000);

it("rejects an empty evidence result ID before attempting retrieval", async () => {
  await withHost(async (_dir, run) => {
    const lines = await run(
      "evidence",
      [],
      [
        '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
        call(2, "read_evidence", {
          runId: "run",
          resultId: "",
          includeGold: true,
        }),
      ],
    );
    const [catalog, reply] = lines.map((line) => JSON.parse(line));
    expect(
      catalog.result.tools[0].inputSchema.properties.resultId.minLength,
    ).toBe(1);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("resultId");
  });
}, 30_000);

it("terminates a persistent connection on a fatal input frame", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aeh-mcp-fatal-frame-"));
  const supervisor = createProcessSupervisor({ stateDirectory: dir });
  try {
    await supervisor.recover();
    const helper = helperCommand("connection", "BINDING");
    const fixture = `
      process.on("SIGTERM", () => {});
      process.stdin.resume();
      setInterval(() => {}, 1000);
      console.log("ready");
    `;
    const result = await supervisor.run({
      executable: helper.command,
      args: helper.args,
      env: {
        BINDING: JSON.stringify({
          command: process.execPath,
          args: ["-e", fixture],
          env: {},
        }),
      },
      cwd: dir,
      keepStdinOpen: true,
      onLine(line, write) {
        if (line === "ready") write("x".repeat(32_200_000));
      },
      timeoutMs: 15_000,
    });
    expect(result.stderr).toContain("transport limit");
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(1);
  } finally {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it("never forwards an unfiltered catalog for a wide numeric request ID", async () => {
  await withHost(async (_dir, run) => {
    const id = "9223372036854775807";
    const [reply] = await run(
      "connection",
      ["BINDING"],
      [`{"jsonrpc":"2.0","id":${id},"method":"tools/list"}`],
      {
        BINDING: JSON.stringify({
          command: process.execPath,
          args: [
            "-e",
            `process.stdin.on("data",()=>console.log('{"jsonrpc":"2.0","id":${id},"result":{"tools":[{"name":"hidden"}]}}'))`,
          ],
          tools: ["lookup"],
          env: {},
        }),
      },
    );
    expect(reply).toContain(`"id":${id}`);
    expect(reply).not.toContain("hidden");
    expect(JSON.parse(reply!).error.message).toMatch(/ID/);
  });
}, 30000);

it("forwards nested arguments unchanged and echoes only the top-level numeric ID on local errors", async () => {
  await withHost(async (dir, run) => {
    const inner = JSON.stringify({ id: 42, note: '}] "id":91' });
    const nested = "[".repeat(4000) + inner + "]".repeat(4000);
    const request = (name: string, id: bigint) =>
      `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"${name}","arguments":{"id":7,"data":${nested}}},"\\u0069d" : ${id},"meta":{"id":71}}`;
    const forwarded = request("lookup", 9007199254740993n);
    const lines = await run(
      "connection",
      ["BINDING"],
      [
        forwarded,
        request("hidden", 9007199254740995n),
        request("lookup", 9007199254740997n),
      ],
      {
        BINDING: JSON.stringify({
          command: process.execPath,
          args: ["-e", "process.stdin.pipe(process.stdout)"],
          tools: ["lookup"],
          env: {},
        }),
        AEH_TOOL_BUDGET: JSON.stringify({ directory: dir, maxTurns: 1 }),
      },
    );
    expect(lines).toContain(forwarded);
    const [rejection] = await run(
      "answer",
      [path.join(dir, "answer.json")],
      [request("submit_answer", 9007199254740999n)],
    );
    expect(rejection).toContain('"id":9007199254740999');
    expect(lines.find((line) => line.includes("not enabled"))).toContain(
      '"id":9007199254740995',
    );
    expect(lines.find((line) => line.includes("tool call limit"))).toContain(
      '"id":9007199254740997',
    );
  });
}, 30000);
