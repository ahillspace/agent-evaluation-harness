import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { discoverHarness } from "./discovery.js";
import type { ProcessSupervisor } from "./process-supervisor.js";

it("discovers Claude local authentication without fabricating a model catalog", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-discovery-"));
  const calls: string[][] = [];
  const supervisor = {
    run: async ({ args }: { args: string[] }) => {
      calls.push(args);
      return {
        exitCode: 0,
        stdout:
          args[0] === "--version"
            ? "2.1.248 (Claude Code)"
            : JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
      };
    },
  } as unknown as ProcessSupervisor;
  try {
    expect(
      await discoverHarness(supervisor, "claude", directory),
    ).toMatchObject({
      id: "claude",
      available: true,
      authenticated: true,
      models: [],
    });
    expect(calls).toEqual([["--version"], ["auth", "status"]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it("rejects Claude versions without restricted mode", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-discovery-"));
  const supervisor = {
    run: async () => ({ exitCode: 0, stdout: "2.1.247 (Claude Code)" }),
  } as unknown as ProcessSupervisor;
  try {
    expect(
      await discoverHarness(supervisor, "claude", directory),
    ).toMatchObject({
      available: false,
      error: expect.stringContaining("2.1.248"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("discovers OpenCode V2 models and local authentication through supported commands", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-discovery-"));
  const calls: string[][] = [];
  const supervisor = {
    run: async ({ args }: { args: string[] }) => {
      calls.push(args);
      if (args.includes("--pure"))
        return { exitCode: 1, stdout: "", stderr: "Unsupported flag" };
      return {
        exitCode: 0,
        stdout:
          args[0] === "--version"
            ? "opencode v2.3.2"
            : args.includes("models")
              ? "anthropic/model\nopenai/model\n"
              : JSON.stringify([
                  {
                    id: "anthropic",
                    connections: [
                      { type: "credential", label: "Local account" },
                    ],
                  },
                ]),
      };
    },
  } as unknown as ProcessSupervisor;
  try {
    expect(
      await discoverHarness(supervisor, "opencode", directory),
    ).toMatchObject({
      available: true,
      authenticated: true,
      models: [{ id: "anthropic/model" }, { id: "openai/model" }],
    });
    expect(calls).toContainEqual(["--standalone", "models"]);
    expect(calls).toContainEqual([
      "--standalone",
      "auth",
      "list",
      "--format",
      "json",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects OpenCode versions that do not support the V2 adapter", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-discovery-"));
  const supervisor = {
    run: async () => ({ exitCode: 0, stdout: "1.18.32" }),
  } as unknown as ProcessSupervisor;
  try {
    expect(
      await discoverHarness(supervisor, "opencode", directory),
    ).toMatchObject({
      available: false,
      error: expect.stringContaining("2.3.2"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(["models", "auth"])(
  "keeps the other OpenCode result when %s fails",
  async (failed) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-discovery-"));
    const supervisor = {
      run: async ({ args }: { args: string[] }) => {
        if (args.includes("--version")) return { exitCode: 0, stdout: "2.3.2" };
        if (args.includes(failed)) {
          if (failed === "models") throw new Error("timed out");
          return { exitCode: 1, stdout: "" };
        }
        return {
          exitCode: 0,
          stdout: args.includes("models")
            ? "openrouter/anthropic/model\n"
            : JSON.stringify([{ connections: [{ type: "credential" }] }]),
        };
      },
    } as unknown as ProcessSupervisor;
    try {
      const info = await discoverHarness(supervisor, "opencode", directory);
      if (failed === "models") expect(info.authenticated).toBe(true);
      else
        expect(info.models.map((model) => model.id)).toEqual([
          "openrouter/anthropic/model",
        ]);
      expect(info.error).toContain("discovery failed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.each([
  { exitCode: 1 },
  { timedOut: true },
  { interrupted: true },
  { outputLimited: true },
  { invalidOutput: true },
  { stdout: '{"loggedIn":"yes"}' },
])(
  "keeps Claude authentication unknown for inconclusive status %o",
  async (failure) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-auth-"));
    const supervisor = {
      run: async ({ args }: { args: string[] }) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "2.1.248" }
          : { exitCode: 0, stdout: '{"loggedIn":true}', ...failure },
    } as unknown as ProcessSupervisor;
    try {
      const info = await discoverHarness(supervisor, "claude", directory);
      expect(info.available).toBe(true);
      expect(info.authenticated).toBeUndefined();
      expect(info.error).toMatch(/authentication/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
