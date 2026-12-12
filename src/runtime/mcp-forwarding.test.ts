import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHarnessBridges } from "./harness.js";
import { McpSession, listMcpTools } from "./mcp-session.js";
import { createProcessSupervisor } from "./platform.js";

const fixture = `
const { createInterface } = require("node:readline");
const send = (id, result) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    send(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
    });
  if (method === "tools/list")
    send(id, {
      tools: [
        {
          name: "lookup",
          inputSchema: {
            type: "object",
            maximum: JSON.rawJSON("9223372036854775807"),
          },
        },
      ],
    });
  if (method === "tools/call")
    send(id, {
      structuredContent: { invoice: JSON.rawJSON("9223372036854775807") },
      content: [],
    });
  if (method === "partial") process.stdout.write("x".repeat(20000));
  if (method === "first") send(id, { text: "€".repeat(3000) });
  if (method === "stalled") process.stdout.write("x".repeat(9000));
  if (method === "invalid" || method === "valid") {
    process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"result":{"text":"');
    process.stdout.write(Buffer.from([method === "valid" ? 0xe2 : 0xff]));
    setTimeout(
      () =>
        process.stdout.write(
          Buffer.concat([Buffer.from([0x82, 0xac]), Buffer.from('�"}}\\n')]),
        ),
      20,
    );
  }
  if (method === "args")
    send(id, {
      first: process.argv[1],
      last: process.argv.at(-1),
      count: process.argv.length - 1,
    });
});
`;

const limit = 16_384;
const processTimeout = 20_000;
const helperTimeout = processTimeout + 5_000;

async function withBridge(
  check: (client: McpSession) => Promise<void>,
  args: string[] = [],
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "aeh-forward-"));
  const supervisor = createProcessSupervisor({ stateDirectory: cwd });
  const env: Record<string, string> = {};
  const [bridge] = createHarnessBridges(
    {
      cwd,
      role: "judge",
      mcp: [
        {
          name: "test",
          command: process.execPath,
          args: ["-e", fixture, ...args],
          env: {},
          tools: ["lookup"],
        },
      ],
    },
    env,
  );
  let client: McpSession | undefined;
  try {
    await supervisor.recover();
    client = new McpSession(supervisor, {
      cwd,
      executable: bridge!.command,
      args: bridge!.args,
      env,
      timeoutMs: processTimeout,
      maxOutputBytes: limit,
    });
    await client.ready;
    await check(client);
  } finally {
    await client?.close();
    await supervisor.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

it(
  "rejects unsafe numeric schema limits and structured values before model projection",
  async () => {
    await withBridge(async (client) => {
      await expect(listMcpTools(client)).rejects.toThrow(/precision/);
      await expect(
        client.request("tools/call", { name: "lookup" }),
      ).rejects.toThrow(/precision/);
    });
  },
  helperTimeout,
);

it(
  "preserves split UTF-8 and rejects malformed provider bytes",
  async () => {
    await withBridge(async (client) => {
      await expect(client.request("valid")).resolves.toEqual({
        text: "€\uFFFD",
      });
      await expect(client.request("invalid")).rejects.toMatchObject({
        code: "evidence_failure",
      });
    });
  },
  helperTimeout,
);

it(
  "stops an over-budget provider frame before its missing newline",
  async () => {
    await withBridge(async (client) => {
      await expect(client.request("partial")).rejects.toMatchObject({
        code: "output_limit",
      });
    });
  },
  helperTimeout,
);

it(
  "charges a stalled frame against the remaining session output budget",
  async () => {
    await withBridge(async (client) => {
      await expect(client.request("first")).resolves.toEqual({
        text: "€".repeat(3000),
      });
      await expect(client.request("stalled")).rejects.toMatchObject({
        code: "output_limit",
      });
    });
  },
  helperTimeout,
);

it.skipIf(process.platform !== "linux")(
  "passes large valid command arguments through the managed bridge",
  async () => {
    const args = Array.from(
      { length: 70 },
      (_, i) => String(i) + "😀".repeat(950),
    );
    await withBridge(async (client) => {
      await expect(client.request("args")).resolves.toEqual({
        first: args[0],
        last: args.at(-1),
        count: args.length,
      });
    }, args);
  },
  helperTimeout,
);
