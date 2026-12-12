import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { runCli } from "./cli.js";

it("shows runnable repository commands with portable file input examples", async () => {
  expect(await runCli(["--help"])).toEqual({
    usage:
      "node dist/cli.js <operation> [--json <JSON> | --file <path> | --stdin] [--url <local endpoint>]",
    discovery: "node dist/cli.js discover",
    examples: [
      "node dist/cli.js workspace.get",
      "node dist/cli.js runs.launch --file launch.json",
      "node dist/cli.js runs.control --file control.json",
    ],
  });
});

it("keeps malformed credential input out of errors", async () => {
  await expect(
    runCli(["connections.save", "--json", '{"credentials":{"apiKey":MARKER}}']),
  ).rejects.toThrow(/^Input must be valid JSON\.$/);
});

it("does not follow redirects or replay commands after losing the response", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    paths.push(req.url!);
    if (req.url === "/other") res.end("{}");
    else if (req.url === "/api/commands/runs.assess") req.socket.destroy();
    else {
      res.writeHead(307, { location: "/other" });
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP port");
    const run = (op: string) =>
      runCli([op, "--url", "http://127.0.0.1:" + address.port]);
    await expect.soft(run("discover")).rejects.toThrow(/redirect/i);
    await expect.soft(run("connections.save")).rejects.toThrow(/redirect/i);
    await expect.soft(run("runs.assess")).rejects.toThrow(/before retrying/);
    expect(paths).toEqual([
      "/api/discovery",
      "/api/commands/connections.save",
      "/api/commands/runs.assess",
    ]);
  } finally {
    server.close();
  }
});
