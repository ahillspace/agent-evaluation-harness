import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { expect, it, vi } from "vitest";
import { createRuntime } from "./index.js";
import { ConnectionService } from "./connections.js";
import { ProcessSupervisor } from "./process-supervisor.js";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

it("redacts credential values before clipping provider stderr", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-provider-error-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const marker = "fixture-private-value";
  vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
    env: {},
    secrets: [marker],
    mcp: [],
  });
  vi.spyOn(ProcessSupervisor.prototype, "recover").mockResolvedValue({
    recovered: 0,
  });
  vi.spyOn(ProcessSupervisor.prototype, "run")
    .mockResolvedValueOnce(supportedVersion)
    .mockResolvedValue({
      stderr: marker + "x".repeat(3001 - marker.length),
      stdout: "",
      exitCode: 1,
      durationMs: 0,
      interrupted: false,
      timedOut: false,
      outputLimited: false,
    });
  try {
    await expect(
      runtime.judge({
        configuration: {
          enabled: true,
          instructions: "",
          agent: {
            harness: "claude",
            model: "fixture",
            settings: {},
            systemPrompt: "",
            connections: [],
            tools: [],
          },
        },
        question: { id: "q", text: "Fixture", tags: [] },
        expected: 0,
        answer: 1,
        artifactDirectory: directory,
        signal: new AbortController().signal,
        timeoutMs: 10000,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/^\[REDACTED\]x+$/),
    });
  } finally {
    vi.restoreAllMocks();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
