import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import type { Json } from "../contracts.js";
import { CodexModelCatalog } from "./codex-model-catalog.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import { ProcessSupervisor } from "./process-supervisor.js";

async function submit(
  answer: Json,
  secret: string,
  raw = JSON.stringify({ answer }),
) {
  const directory = await mkdtemp(join(tmpdir(), "aeh-managed-answer-"));
  const runtime = createRuntime({ stateDirectory: directory });
  try {
    vi.spyOn(CodexModelCatalog.prototype, "prepare").mockResolvedValue(
      join(directory, "catalog.json"),
    );
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      mcp: [],
      env: {},
      secrets: [secret],
    });
    vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
      async (spec) => {
        await writeFile(join(spec.cwd, "answer.json"), raw);
        spec.onLine?.(
          '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":1}}',
          () => {},
        );
        return {
          exitCode: 0,
          stdout: "",
          stderr: "",
          interrupted: false,
          timedOut: false,
          outputLimited: false,
          durationMs: 1,
        };
      },
    );
    return await runtime.execute({
      target: { kind: "managed", agent: fixtureAgent },
      question: { id: "q", text: "Result?", tags: [] },
      runId: "run",
      attemptId: "attempt",
      artifactDirectory: directory,
      repetition: 1,
      timeoutMs: 5000,
      maxOutputBytes: 100000,
      signal: new AbortController().signal,
      onEvent() {},
      async checkpoint() {},
    });
  } finally {
    vi.restoreAllMocks();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it.each([
  { answer: "NORTH", secret: "NORTH" },
  { answer: 12345, secret: "12345" },
  { answer: { 'a"b': "ok" }, secret: 'a"b' },
])(
  "blocks a credential-bearing submitted answer before grading",
  async ({ answer, secret }) => {
    const failure = await submit(answer, secret).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: "evidence_failure",
      message: expect.stringMatching(/credential/),
      executionFailure: {
        transient: false,
        usage: { inputTokens: 12, outputTokens: 1 },
      },
    });
    expect(JSON.stringify(failure)).not.toContain(
      JSON.stringify(secret).slice(1, -1),
    );
  },
);

it("preserves unrelated JSON values including a literal redaction marker", async () => {
  const answer = { n: 123, label: "[REDACTED]" };
  await expect(submit(answer, "NORTH")).resolves.toMatchObject({ answer });
});

it("distinguishes a corrupt answer file from no submission and keeps usage", async () => {
  await expect(submit(null, "TEST", '{"answer":')).rejects.toMatchObject({
    code: "evidence_failure",
    executionFailure: { usage: { inputTokens: 12, outputTokens: 1 } },
  });
});
