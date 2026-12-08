import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodexNativeCatalog } from "./codex-model-catalog.js";
import type { ProcessSupervisor } from "./process-supervisor.js";

it("copies installed model metadata and changes only native tool exposure, with an isolated catalog per invocation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-native-catalog-"));
  const original = {
    models: [
      {
        slug: "fixture",
        tool_mode: "code_mode_only",
        apply_patch_tool_type: "freeform",
        experimental_supported_tools: ["clock"],
        context_window: 12345,
        multi_agent_version: "v2",
      },
      { slug: "other", tool_mode: "code_mode_only", context_window: 23456 },
    ],
  };
  const run = vi
    .fn<ProcessSupervisor["run"]>()
    .mockImplementation(async (spec) => ({
      exitCode: 0,
      durationMs: 1,
      stdout: spec.args.includes("--version")
        ? "codex-cli fixture\n"
        : JSON.stringify(original),
      stderr: "",
      interrupted: false,
      timedOut: false,
      outputLimited: false,
    }));
  const catalogs = new CodexNativeCatalog({ run }, directory);
  try {
    const first = await catalogs.prepare({
      model: "fixture",
      directory,
      timeoutMs: 1000,
    });
    const result = JSON.parse(await readFile(first, "utf8"));
    expect(result).toEqual({
      models: [
        {
          ...original.models[0],
          tool_mode: "direct",
          apply_patch_tool_type: null,
          experimental_supported_tools: [],
        },
        original.models[1],
      ],
    });
    const provenance = JSON.parse(
      await readFile(
        path.join(directory, "native-model-catalog-provenance.json"),
        "utf8",
      ),
    );
    expect(provenance).toMatchObject({
      model: "fixture",
      sourceCliVersion: "codex-cli fixture",
      changedFields: [
        "tool_mode",
        "apply_patch_tool_type",
        "experimental_supported_tools",
      ],
    });
    expect(provenance.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(provenance.nativeSha256).toMatch(/^[0-9a-f]{64}$/);
    await catalogs.prepare({
      model: "fixture",
      directory: path.join(directory, "second"),
      timeoutMs: 1000,
    });
    expect(run).toHaveBeenCalledTimes(2);
    await expect(
      catalogs.prepare({ model: "unknown", directory, timeoutMs: 1000 }),
    ).rejects.toThrow("No installed Codex model metadata for unknown");
    expect(original.models[0]!.tool_mode).toBe("code_mode_only");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects incomplete catalog exports instead of silently leaving Code Mode enabled", async () => {
  const run = vi.fn<ProcessSupervisor["run"]>().mockResolvedValue({
    exitCode: 0,
    durationMs: 1,
    stdout: "{}",
    stderr: "",
    interrupted: false,
    timedOut: false,
    outputLimited: false,
  });
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-invalid-catalog-"));
  try {
    await expect(
      new CodexNativeCatalog({ run }, directory).prepare({
        model: "fixture",
        directory,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("invalid bundled model catalog");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
