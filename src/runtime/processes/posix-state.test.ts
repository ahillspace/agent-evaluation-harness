import { describe, expect, it, vi } from "vitest";
import { verifyOwner } from "./posix-state.js";

const snapshot = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", () => ({
  execFile(
    _file: string,
    _args: string[],
    _options: unknown,
    callback: (error: null, result: { stdout: string }) => void,
  ) {
    callback(null, { stdout: snapshot() });
  },
}));

describe.skipIf(process.platform === "win32")(
  "watchdog ownership during exit",
  () => {
    const started = "Sat Dec 12 00:20:43 2026";
    const verify = () => verifyOwner(process.pid, started, "scope", "/helper");
    const row = (state: string, command: string) =>
      `${process.getuid!()} ${state} ${started} ${command}`;

    it.each(["[node-MainThread]", ""])(
      "confirms exit after the live command disappears (%s)",
      async (command) => {
        snapshot
          .mockReturnValueOnce(row("R", command))
          .mockReturnValue(row("Z", "[node] <defunct>"));
        await expect(verify()).resolves.toBe(false);
      },
    );

    it.each(["[node-MainThread]", "unrelated", "/helper scope"])(
      "never authorizes a signal after an ambiguous command followed by %s",
      async (command) => {
        snapshot
          .mockReturnValueOnce(row("R", "[node-MainThread]"))
          .mockReturnValue(row("S", command));
        await expect(verify()).rejects.toThrow(/identity changed/);
      },
    );

    it.each(["owner", "start time", "command"] as const)(
      "rejects a different %s even if the process subsequently exits",
      async (field) => {
        const ambiguous = row("R", "[node-MainThread]");
        const changed = {
          owner: ambiguous.replace(/^\d+/, String(process.getuid!() + 1)),
          "start time": ambiguous.replace("00:20:43", "00:20:44"),
          command: row("S", "/different scope"),
        };
        snapshot
          .mockReturnValueOnce(changed[field])
          .mockReturnValue(row("Z", ""));
        await expect(verify()).rejects.toThrow(/identity changed/);
      },
    );
  },
);
