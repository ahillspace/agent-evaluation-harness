import { targetFixture } from "../fixtures/runtime-targets.js";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  jevProfileSettingsSchema,
  type CommandName,
  type CommandResultMap,
  type Json,
  type JudgeEvidence,
  type RuntimePort,
} from "../../src/contracts.js";
import { createApplication } from "../../src/application/application.js";
import { startServer } from "../../src/server.js";

const executeFile = promisify(execFile);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(eventCount = 1) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-jev-transport-"));
  cleanups.push(() => rm(dataDirectory, { recursive: true, force: true }));
  const calls = { target: 0, llm: 0, jev: 0 };
  const evidence: JudgeEvidence[] = [];
  const runtime: RuntimePort = {
    recover: async () => ({ recovered: [], errors: [] }),
    close: async () => {},
    discover: async () => ({
      harnesses: [],
      connectionProviders: [],
      maxConcurrency: 1,
    }),
    listConnections: async () => [],
    saveConnection: async () => {
      throw new Error("Unused operation");
    },
    deleteConnection: async () => {},
    testConnection: async () => ({ ok: true, message: "Fixture only" }),
    ...targetFixture,
    resolveAgent: async (agent) => structuredClone(agent),
    execute: async (input) => {
      calls.target++;
      expect(input.question).not.toHaveProperty("expected");
      for (let index = 0; index < eventCount; index++) {
        input.onEvent({
          type: "tool.completed",
          message: `Fixture event ${index}`,
          data: { index, answer: 42 },
        });
      }
      return {
        answer: 42,
        text: "42",
        usage: { inputTokens: 10, outputTokens: 1 },
      };
    },
    judge: async () => {
      calls.llm++;
      return {
        verdict: true,
        explanation: "LLM fixture verdict",
        usage: { inputTokens: 10, outputTokens: 1 },
      };
    },
    researcher: async () => {
      throw new Error("Unused operation");
    },
    classifier: {
      resolveConnection: async (connectionId) => ({
        connectionId,
        provider: "typesafe",
        settings: {},
        credentialFields: ["apiKey"],
      }),
      evaluate: async (input) => {
        calls.jev++;
        evidence.push(structuredClone(input.evidence));
        const request = JSON.parse(
          JSON.stringify({
            state: input.evidence,
            instructions: input.criteria.instructions,
          }),
        ) as Json;
        input.onRequest(request);
        const checks = {
          answer: {
            choice: "acceptable",
            probabilities: {
              acceptable: 0.96,
              incorrect: 0.02,
              insufficient_evidence: 0.02,
            },
            confidence: 0.94,
          },
          evidence: {
            choice: "supported",
            probabilities: {
              supported: 0.96,
              contradicted: 0.02,
              insufficient_evidence: 0.02,
            },
            confidence: 0.94,
          },
          reference: {
            choice: "consistent",
            probabilities: {
              consistent: 0.96,
              suspected_issue: 0.02,
              unknown: 0.02,
            },
            confidence: 0.94,
          },
        };
        return {
          request,
          response: { model: "jev-1.13.0", checks },
          model: "jev-1.13.0",
          checks,
          usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.0000042 },
        };
      },
    },
  };
  const application = await createApplication({ dataDirectory, runtime });
  const server = await startServer({ application, port: 0 });
  cleanups.push(() => server.close());
  async function post<K extends CommandName>(
    operation: K,
    input: unknown,
  ): Promise<CommandResultMap[K]> {
    const response = await fetch(`${server.url}/api/commands/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = (await response.json()) as CommandResultMap[K];
    expect(response.ok, JSON.stringify(body)).toBe(true);
    return body;
  }
  async function cli<K extends CommandName>(
    operation: K,
    input: unknown,
  ): Promise<CommandResultMap[K]> {
    const output = await executeFile(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve("src/cli.ts"),
        operation,
        "--url",
        server.url,
        "--json",
        JSON.stringify(input),
      ],
      { windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(output.stdout) as CommandResultMap[K];
  }
  const bank = await post("banks.create", {
    name: "Jev transport fixture",
    questions: [{ id: "q1", text: "Return the count", expected: 42 }],
  });
  const profile = await post("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Reviewed criteria",
    settings: jevProfileSettingsSchema.parse({
      instructions: "Use the reference and recorded tool evidence.",
    }),
  });
  const selection = {
    connectionId: "typesafe-fixture",
    profileRevisionId: profile.id,
    model: "jev-1.13.0",
  };
  const agent = {
    harness: "codex",
    model: "fixture-model",
    systemPrompt: "Return the count.",
    tools: [],
    connections: [],
  };
  return {
    application,
    server,
    calls,
    evidence,
    post,
    cli,
    bank,
    profile,
    selection,
    agent,
  };
}

describe("Jev browser and agent operations", () => {
  it("records independent live judges without changing the deterministic score", async () => {
    const app = await fixture();
    const launched = await app.post("runs.launch", {
      bankRevisionId: app.bank.id,
      agent: app.agent,
      judge: { enabled: true, agent: app.agent },
      jevJudge: app.selection,
    });
    await app.application.waitForIdle();
    const run = await app.post("runs.get", { runId: launched.run.id });
    expect(app.calls).toEqual({ target: 1, llm: 1, jev: 1 });
    expect(run.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
      "correct",
    );
    expect(run.scoreSets[0]?.assessments[0]?.judge?.verdict).toBe(true);
    expect(run.jevAssessments).toHaveLength(1);
    expect(run.jevAssessments[0]?.published).toBe(true);
    expect(run.jevAssessments[0]?.checks?.answer.choice).toBe("acceptable");
    expect(run.jevAssessments[0]).not.toHaveProperty("request");
    expect(JSON.stringify(app.evidence[0])).not.toContain(
      "LLM fixture verdict",
    );
    const exported = await app.post("runs.export-agent", { runId: run.run.id });
    expect(JSON.stringify(exported)).not.toContain("Reviewed criteria");
    expect(JSON.stringify(exported)).not.toContain("typesafe-fixture");
  });

  it("compares saved answers without event history and publishes through CLI without more inference", async () => {
    const app = await fixture(5_005);
    const launched = await app.post("runs.launch", {
      bankRevisionId: app.bank.id,
      agent: app.agent,
    });
    await app.application.waitForIdle();
    const run = await app.post("runs.get", { runId: launched.run.id });
    const attemptId = run.results[0]!.completedAttemptId!;
    const input = {
      runId: run.run.id,
      attemptId,
      configuration: app.selection,
      idempotencyKey: "same-preview",
    };
    const preview = await app.post("jev.preview", input);
    expect(preview.status).toBe("completed");
    expect(preview.published).toBe(false);
    expect(preview.request).toBeDefined();
    expect(preview.response).toBeDefined();
    expect(preview.evidence.schemaVersion).toBe(2);
    expect(preview.evidence).not.toHaveProperty("trace");
    expect(preview.evidence).not.toHaveProperty("publicTarget");
    expect(preview.evidence).not.toHaveProperty("finalText");
    const serialized = JSON.stringify(preview.evidence);
    expect(serialized).not.toContain("Fixture event");
    expect(serialized).not.toContain("evaluation.completed");
    const recordedEvents = await app.post("runs.attempt-events", {
      runId: run.run.id,
      attemptId,
    });
    expect(
      recordedEvents.events.some(
        (event) => event.message === "Fixture event 0",
      ),
    ).toBe(true);
    const repeated = await app.cli("jev.preview", input);
    expect(repeated.id).toBe(preview.id);
    await app.post("jev.profiles.publish", {
      bankId: app.bank.bankId,
      name: "New future criteria",
      settings: {
        instructions: "Different instructions for future assessments.",
      },
    });
    const published = await app.cli("jev.publish", {
      assessmentId: preview.id,
    });
    expect(published.published).toBe(true);
    expect(published.configurationHash).toBe(preview.configurationHash);
    expect(published.request).toEqual(preview.request);
    expect(published.response).toEqual(preview.response);
    expect(published.configuration.profile.id).toBe(app.profile.id);
    expect(app.calls).toEqual({ target: 1, llm: 0, jev: 1 });
    const final = await app.post("runs.get", { runId: run.run.id });
    expect(final.scoreSets).toEqual(run.scoreSets);
  }, 30_000);
});

it("round-trips literal Jev question IDs through CLI publication and grading", async () => {
  const app = await fixture();
  const bank = await app.post("banks.create", {
    name: "Literal IDs",
    questions: ["__proto__", "ordinary"].map((id) => ({
      id,
      text: "Count?",
      expected: 42,
    })),
  });
  const questionOverrides: Record<string, { instructions: string }> = {
    ["__proto__"]: { instructions: "Count duplicates" },
    ordinary: { instructions: "Count distinct values" },
  };
  const published = await app.cli("jev.profiles.publish", {
    bankId: bank.bankId,
    name: "Counts",
    settings: { questionOverrides },
  });
  expect(published.settings.questionOverrides).toEqual(questionOverrides);
  const detail = await app.post("banks.get", { bankId: bank.bankId });
  expect(detail.jevProfiles[0]!.settings.questionOverrides).toEqual(
    questionOverrides,
  );
  const { run } = await app.post("runs.launch", {
    bankRevisionId: bank.id,
    agent: app.agent,
    jevJudge: { connectionId: app.selection.connectionId },
  });
  await app.application.waitForIdle();
  const view = await app.post("runs.get", { runId: run.id });
  expect(view.jevAssessments).toHaveLength(2);
  for (const { id } of view.jevAssessments) {
    const { evidence, request } = await app.post("jev.get", {
      assessmentId: id,
    });
    expect(request).toMatchObject(questionOverrides[evidence.question.id]!);
  }
}, 30_000);
