import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRuntime } from "./index.js";
import type { RuntimeEvent } from "../contracts.js";
import type { ProcessSpec } from "./process-supervisor.js";

const processes = vi.hoisted(() => ({ commands: [] as string[][] }));

vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {},
    supervisor: {
      recover: async () => ({ recovered: 0 }),
      close: async () => {},
      run: async (spec: ProcessSpec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        processes.commands.push(spec.args);
        spec.onLine?.(
          JSON.stringify({
            type: "tool_use",
            sessionID: "fixture-session",
            part: {
              type: "tool",
              tool: "fixture_lookup",
              state: {
                status: "completed",
                output: "Partial output",
                metadata: {
                  metadata: {
                    truncated: true,
                    outputPath: "/native/result.txt",
                  },
                },
              },
            },
          }),
          () => {},
        );
        return {
          exitCode: 0,
          interrupted: false,
          timedOut: false,
          outputLimited: false,
          stdout: "",
          stderr: "",
        };
      },
    },
  }),
}));

it("records native OpenCode output truncation as an execution limit rather than grading a partial answer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-truncated-tool-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const events: RuntimeEvent[] = [];
  try {
    await expect(
      runtime.execute({
        target: {
          kind: "managed",
          agent: {
            harness: "opencode",
            model: "openai/fixture",
            systemPrompt: "Fixture",
            settings: {},
            tools: [],
            connections: [],
          },
        },
        runId: "fixture",
        attemptId: "fixture",
        repetition: 1,
        question: { id: "fixture", text: "Inspect a result", tags: [] },
        artifactDirectory: directory,
        timeoutMs: 1000,
        maxOutputBytes: 1000,
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
        checkpoint: async () => {},
      }),
    ).rejects.toMatchObject({
      code: "output_limit",
      executionFailure: { category: "harness" },
    });
    expect(events.some((event) => event.type === "tool.completed")).toBe(true);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("refuses a missing OpenCode research conversation before sending another model turn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-missing-research-"));
  const runtime = createRuntime({ stateDirectory: directory });
  processes.commands.length = 0;
  try {
    await expect(
      runtime.researcher({
        sessionId: "fixture",
        conversationId: "missing-session",
        configuration: {
          harness: "opencode",
          model: "openai/fixture",
          systemPrompt: "Fixture",
          settings: {},
          tools: [],
          connections: [],
        },
        message: "Continue the existing research",
        artifactDirectory: directory,
        timeoutMs: 1000,
        signal: new AbortController().signal,
        onEvent: () => {},
        readEvidence: async () => ({}),
      }),
    ).rejects.toMatchObject({ code: "continuity_failed" });
    expect(processes.commands).toEqual([
      [
        "--standalone",
        "api",
        "session.get",
        "--param",
        "sessionID=missing-session",
      ],
    ]);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
