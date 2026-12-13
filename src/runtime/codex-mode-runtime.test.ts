import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRuntime } from "./index.js";
import { createToolAllowance } from "./tool-budget.js";
import type { ProcessSpec } from "./process-supervisor.js";
import type { RuntimeEvent } from "../contracts.js";

const fixture = vi.hoisted(() => ({
  instructions: "",
  commands: [] as string[][],
  onExec: vi.fn<(spec: ProcessSpec) => void>(),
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
            models: [
              {
                slug: "fixture",
                tool_mode: "code_mode_only",
                supported_reasoning_levels: [
                  { effort: "low" },
                  { effort: "max" },
                ],
              },
            ],
          });
        else if (spec.args.includes("--version")) stdout = "codex-cli fixture";
        else {
          fixture.onExec(spec);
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

it("charges a Codex resource helper before admitting the next MCP call", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-codex-limits-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const admissions: boolean[] = [];
  fixture.onExec.mockImplementationOnce((spec) => {
    const admit = createToolAllowance(JSON.parse(spec.env!.AEH_TOOL_BUDGET!));
    const notify = (type: string, server: string, tool: string) =>
      spec.onLine?.(
        JSON.stringify({ type, item: { type: "mcp_tool_call", server, tool } }),
        () => {},
      );
    notify("item.started", "codex", "list_mcp_resources");
    notify("item.completed", "codex", "list_mcp_resources");
    notify("item.started", "evidence", "read_evidence");
    admissions.push(admit(), admit());
  });
  try {
    await runtime.researcher({
      sessionId: "fixture",
      configuration: {
        harness: "codex",
        model: "fixture",
        systemPrompt: "Review",
        settings: { codeMode: false, maxTurns: 2 },
        tools: [],
        connections: [],
      },
      message: "Review",
      artifactDirectory: directory,
      timeoutMs: 10000,
      signal: new AbortController().signal,
      onEvent() {},
      readEvidence: async () => ({}),
    });
    expect(admissions).toEqual([true, false]);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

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

it("rejects efforts the CLI would silently change before freezing Codex settings", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-codex-effort-"));
  const runtime = createRuntime({ stateDirectory: directory });
  const resolve = (
    model: string,
    reasoningEffort: string,
    codeMode?: boolean,
  ) =>
    runtime.resolveAgent({
      harness: "codex",
      model,
      systemPrompt: "Fixture",
      settings: {
        reasoningEffort,
        ...(codeMode === undefined ? {} : { codeMode }),
      },
      tools: [],
      connections: [],
    });
  try {
    for (const mode of [false, true, undefined]) {
      await expect(resolve("fixture", "ultra", mode)).rejects.toMatchObject({
        code: "configuration_error",
        message: expect.stringMatching(/ultra.*fixture.*low.*max/),
      });
      await expect(resolve("fixture", "max", mode)).resolves.toMatchObject({
        settings: { reasoningEffort: "max" },
      });
    }
    await expect(resolve("alias", "ultra")).resolves.toMatchObject({
      model: "alias",
      settings: { reasoningEffort: "ultra" },
    });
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

it("checkpoints native judge provenance even when the provider returns an invalid verdict", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-codex-judge-"));
  const runtime = createRuntime({ stateDirectory: directory });
  fixture.commands.length = 0;
  const configured = vi.fn(() =>
    fixture.commands.some((args) => args.includes("exec")),
  );
  try {
    await expect(
      runtime.judge({
        configuration: {
          enabled: true,
          instructions: "Judge",
          agent: {
            harness: "codex",
            model: "fixture",
            systemPrompt: "Judge",
            settings: { codeMode: false },
            tools: [],
            connections: [],
          },
        },
        question: { id: "q", text: "Question", tags: [] },
        expected: 1,
        answer: 1,
        artifactDirectory: directory,
        signal: new AbortController().signal,
        timeoutMs: 10000,
        onConfigured: configured,
      }),
    ).rejects.toThrow();
    expect(configured).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "fixture",
        sourceCliVersion: "codex-cli fixture",
        nativeSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
    expect(configured).toHaveReturnedWith(false);
    expect(fixture.commands.some((args) => args.includes("exec"))).toBe(true);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([true, false])(
  "checks frozen Codex effort before exec with codeMode=%s",
  async (codeMode) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-codex-frozen-"));
    const runtime = createRuntime({ stateDirectory: directory });
    fixture.commands.length = 0;
    const settings = { codeMode, reasoningEffort: "ultra" };
    try {
      await expect(
        runtime.execute({
          target: {
            kind: "managed",
            agent: {
              harness: "codex",
              model: "fixture",
              systemPrompt: "Fixture",
              settings,
              tools: [],
              connections: [],
            },
          },
          question: { id: "q", text: "Test", tags: [] },
          runId: "run",
          attemptId: "attempt",
          repetition: 1,
          artifactDirectory: directory,
          timeoutMs: 5000,
          maxOutputBytes: 100000,
          signal: new AbortController().signal,
          onEvent() {},
          async checkpoint() {},
        }),
      ).rejects.toMatchObject({
        code: "configuration_error",
        message: expect.stringMatching(/ultra.*fixture.*low.*max/),
        executionFailure: { retrySafety: "not-started" },
      });
      expect(fixture.commands.some((args) => args.includes("exec"))).toBe(
        false,
      );
      expect(settings.reasoningEffort).toBe("ultra");
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
