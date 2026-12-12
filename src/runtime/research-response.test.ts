import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixtureAgent } from "../../tests/fixtures/application.js";
import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { ConnectionService } from "./connections.js";
import { createRuntime } from "./index.js";
import { ProcessSupervisor } from "./process-supervisor.js";

const marker = "fixture-private";

it.each([marker, "fixture-\\u0070rivate", "[REDACTED]", "safe"])(
  "accepts only unchanged researcher proposals (%s)",
  async (value) => {
    const directory = await mkdtemp(join(tmpdir(), "aeh-research-response-"));
    const runtime = createRuntime({ stateDirectory: directory });
    vi.spyOn(ConnectionService.prototype, "materialize").mockResolvedValue({
      env: {},
      secrets: [marker],
      mcp: [],
    });
    vi.spyOn(ProcessSupervisor.prototype, "run").mockImplementation(
      async (spec) => {
        if (spec.args[0] === "--version") return supportedVersion;
        const text = JSON.stringify({
          control: "continue",
          proposal: { ...fixtureAgent, systemPrompt: "Use VALUE" },
        }).replace("VALUE", value);
        const send = (packet: object) =>
          spec.onLine?.(
            JSON.stringify({ session_id: "session", ...packet }),
            () => {},
          );
        const content = [{ type: "text", text }];
        send({
          type: "assistant",
          message: {
            id: "a",
            content:
              value === "safe"
                ? [{ type: "thinking", thinking: marker }, ...content]
                : content,
          },
        });
        send({
          type: "result",
          subtype: "success",
          usage: { input_tokens: 8, output_tokens: 3 },
        });
        return { ...supportedVersion, stdout: "" };
      },
    );
    try {
      const events: unknown[] = [];
      const turn = runtime.researcher({
        configuration: { ...fixtureAgent, harness: "claude" },
        artifactDirectory: directory,
        sessionId: "research",
        message: "Improve the prompt",
        timeoutMs: 3000,
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
        readEvidence: async () => null,
      });
      if (value === "safe") {
        const result = await turn;
        expect(result).toMatchObject({
          proposal: { systemPrompt: "Use safe" },
          usage: { inputTokens: 8, outputTokens: 3 },
        });
        for (const evidence of [events, result.transcript]) {
          expect(JSON.stringify(evidence)).toContain('"thinking":"[REDACTED]"');
          expect(JSON.stringify(evidence)).not.toContain(marker);
        }
      } else if (value === "[REDACTED]")
        await expect(turn).resolves.toMatchObject({
          proposal: { systemPrompt: "Use [REDACTED]" },
        });
      else
        await expect(turn).rejects.toMatchObject({
          code: "invalid_research_response",
          message: expect.stringContaining("credential"),
          executionFailure: { usage: { inputTokens: 8, outputTokens: 3 } },
        });
    } finally {
      vi.restoreAllMocks();
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
