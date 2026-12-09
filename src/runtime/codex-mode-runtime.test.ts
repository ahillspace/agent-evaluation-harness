import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRuntime } from "./index.js";
import type { ProcessSpec } from "./process-supervisor.js";
import type { RuntimeEvent } from "../contracts.js";

const fixture = vi.hoisted(() => ({
  instructions: "",
  commands: [] as string[][],
}));
vi.mock("./platform.js", () => ({
  createPlatformServices: () => ({
    secrets: {},
    supervisor: {
      recover: async () => ({ recovered: 0 }),
      close: async () => {},
      run: async (spec: ProcessSpec) => {
        fixture.commands.push(spec.args);
        let stdout = "";
        if (spec.args.includes("--bundled"))
          stdout = JSON.stringify({
            models: [{ slug: "fixture", tool_mode: "code_mode_only" }],
          });
        else if (spec.args.includes("--version")) stdout = "codex-cli fixture";
        else {
          fixture.instructions = await readFile(
            path.join(spec.cwd!, "instructions.txt"),
            "utf8",
          );
          for (const event of [
            { type: "thread.started", thread_id: "fixture-conversation" },
            {
              type: "item.completed",
              item: {
                type: "agent_message",
                text: JSON.stringify({
                  message: "Reviewed",
                  disposition: "keep",
                  control: "continue",
                }),
              },
            },
          ])
            spec.onLine?.(JSON.stringify(event), () => {});
        }
        return {
          exitCode: 0,
          durationMs: 1,
          interrupted: false,
          timedOut: false,
          outputLimited: false,
          stdout,
          stderr: "",
        };
      },
    },
  }),
}));

it("rejects unsupported native-mode model metadata during resolution before target execution", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "aeh-native-validation-"),
  );
  const runtime = createRuntime({ stateDirectory: directory });
  fixture.commands.length = 0;
  try {
    await expect(
      runtime.resolveAgent({
        harness: "codex",
        model: "unknown",
        systemPrompt: "Fixture",
        settings: { codeMode: false },
        tools: [],
        connections: [],
      }),
    ).rejects.toMatchObject({ code: "configuration_error" });
    expect(fixture.commands).toHaveLength(2);
    expect(fixture.commands.some((args) => args.includes("exec"))).toBe(false);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([true, false])(
  "keeps the researcher evidence instructions consistent with codeMode=%s",
  async (codeMode) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "aeh-research-tool-mode-"),
    );
    const runtime = createRuntime({ stateDirectory: directory });
    fixture.commands.length = 0;
    const events: RuntimeEvent[] = [];
    try {
      const turn = await runtime.researcher({
        sessionId: "fixture",
        configuration: {
          harness: "codex",
          model: "fixture",
          systemPrompt: "Inspect saved evidence.",
          settings: { codeMode },
          tools: [],
          connections: [],
        },
        message: "Review the existing run",
        artifactDirectory: directory,
        timeoutMs: 2000,
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
        readEvidence: async () => ({}),
      });
      expect(turn.conversationId).toBe("fixture-conversation");
      expect(fixture.instructions).toContain("read_evidence");
      expect(fixture.instructions.includes("functions.exec")).toBe(codeMode);
      if (!codeMode)
        expect(fixture.instructions).toContain("mcp__evidence.read_evidence");
      expect(events.some((event) => event.type === "runtime.configured")).toBe(
        !codeMode,
      );
      if (!codeMode)
        expect(
          events.find((event) => event.type === "runtime.configured")?.data,
        ).toMatchObject({
          sourceCliVersion: "codex-cli fixture",
          sourceSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
      const command = fixture.commands.find((args) => args.includes("exec"))!;
      expect(command[command.indexOf("code_mode_host") - 1]).toBe(
        codeMode ? "--enable" : "--disable",
      );
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
