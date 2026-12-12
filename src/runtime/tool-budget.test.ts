import { expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { helperCommand } from "./harness.js";
import { createToolAllowance } from "./tool-budget.js";
import { createProcessSupervisor } from "./platform.js";

it("shares the last slot across native tools and concurrent MCP helpers without charging for immutable receipts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aeh-tool-budget-"));
  const supervisor = createProcessSupervisor({ stateDirectory: dir });
  try {
    await supervisor.recover();
    const budget = { directory: dir, maxTurns: 2 };
    const reserveNative = createToolAllowance(budget);
    expect(reserveNative()).toBe(true);
    const send = async (id: number, allowance = budget) => {
      const helper = helperCommand("answer", path.join(dir, id + ".json"));
      const result = await supervisor.run({
        executable: helper.command,
        args: helper.args,
        cwd: dir,
        env: {
          AEH_TOOL_BUDGET: JSON.stringify(allowance),
        },
        input:
          [42, 99]
            .map((answer) =>
              JSON.stringify({
                jsonrpc: "2.0",
                id: answer,
                method: "tools/call",
                params: { name: "submit_answer", arguments: { answer } },
              }),
            )
            .join("\n") + "\n",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    };
    const outputs = await Promise.all([send(0), send(1)]);
    expect(reserveNative()).toBe(false);
    const winner = outputs.findIndex((text) =>
      text.includes("Answer recorded."),
    );
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(outputs[winner]).toContain("already recorded");
    expect(outputs[1 - winner]).toContain("tool call limit");
    expect(
      JSON.parse(await readFile(path.join(dir, winner + ".json"), "utf8")),
    ).toEqual({ answer: 42 });
    await expect(
      readFile(path.join(dir, 1 - winner + ".json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // Another invocation starts fresh. A duplicate receipt leaves one native slot.
    const other = {
      directory: await mkdtemp(path.join(dir, "other-")),
      maxTurns: 2,
    };
    const otherNative = createToolAllowance(other);
    const replay = await send(2, other);
    expect(replay).toContain("Answer recorded.");
    expect(replay).toContain("already recorded");
    expect(otherNative()).toBe(true);
    expect(otherNative()).toBe(false);
    expect(reserveNative()).toBe(false);
  } finally {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
