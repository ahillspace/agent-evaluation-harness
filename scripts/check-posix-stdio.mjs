import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessSupervisor } from "../dist/runtime/platform.js";

// Run the built helpers because tsx initializes their output streams early,
// masking changes to the target's blocking mode after spawn.
if (process.platform !== "win32") {
  const directory = await mkdtemp(join(tmpdir(), "aeh-stdio-"));
  const supervisor = createProcessSupervisor({ stateDirectory: directory });
  try {
    await supervisor.recover();
    const input = "0123456789abcdef".repeat(65536);
    const result = await supervisor.run({
      executable: "/bin/sh",
      args: [
        "-c",
        "cat >input && cat input && echo diagnostic >&2 && cat input >&2",
      ],
      cwd: directory,
      input,
      timeoutMs: 15000,
    });
    assert.equal(
      result.exitCode,
      0,
      `Synchronous write failed: ${result.stderr.slice(-200)}`,
    );
    assert.ok(
      result.stdout === input,
      "Synchronous stdout changed or was truncated",
    );
    assert.ok(
      result.stderr === "diagnostic\n" + input,
      "Synchronous stderr changed or was truncated",
    );
  } finally {
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  }
}
