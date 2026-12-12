import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, afterEach, vi } from "vitest";
import {
  fixtureRuntime,
  fixtureAgent as agent,
} from "../../tests/fixtures/application.js";
import { createApplication } from "./application.js";
import { createRuntime } from "../runtime/index.js";
import type { CommandInput, Json, RuntimePort } from "../contracts.js";
import type { HttpTargetConfig } from "../contracts/http-target.js";

const marker = "private-answer-98493";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function setup(runtime: RuntimePort, expected: Json = marker) {
  const directory = await mkdtemp(join(tmpdir(), "target-isolation-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  const app = await createApplication({ dataDirectory: directory, runtime });
  cleanups.push(() => app.close());
  const bank = await app.execute("banks.create", {
    name: "Fixtures",
    questions: [
      { id: "q", text: "Question", expected },
      { id: "n", text: "Count", expected: 42 },
    ],
  });
  return { app, bankRevisionId: bank.id };
}

it.each(["environment", "authToken", "personalAccessTokenSecret"])(
  "rejects %s credentials before saving a session or running a target",
  async (key) => {
    const execute = vi.fn(fixtureRuntime().execute);
    const { app, bankRevisionId } = await setup(fixtureRuntime({ execute }));
    await expect(
      app.execute("research.launch", {
        baseline: { agent, bankRevisionId },
        researcher: agent,
        objective: "Improve",
        searchSpace: {
          settings:
            key === "environment"
              ? { environment: [{ ANTHROPIC_API_KEY: "example" }] }
              : { [key]: ["example"] },
        },
      }),
    ).rejects.toThrow(/credentials/);
    expect(execute).not.toHaveBeenCalled();
    expect((await app.execute("workspace.get", {})).researchSessions).toEqual(
      [],
    );
  },
);

it.each([
  "plain",
  "typed",
  "structured",
  "pretty",
  "alias",
  "inline",
  "bracketed",
  "markdown",
  "nested",
  "fragment",
  "citation",
  "safe",
])(
  "checks research proposals against disclosed answers (%s)",
  async (example) => {
    const copy = !["safe", "fragment", "citation"].includes(example);
    const target = { ...agent, harness: "claude" };
    const execute = vi.fn(fixtureRuntime().execute);
    const researcher: RuntimePort["researcher"] = async ({
      message,
      conversationId,
      readEvidence,
    }) => {
      if (conversationId)
        return {
          conversationId,
          message: "Done",
          control: "stop",
          disposition: "keep",
        };
      const { baselineRun } = JSON.parse(message) as {
        baselineRun: { runId: string };
      };
      const publicEvidence = (await readEvidence({
        runId: baselineRun.runId,
      })) as { results: { resultId: string }[] };
      const evidence = (await readEvidence({
        runId: baselineRun.runId,
        resultId:
          example === "typed" ? publicEvidence.results[0]!.resultId : undefined,
        includeGold: true,
      })) as { results: { expected: Json }[] };
      const answer = evidence.results[0]!.expected;
      const prompts: Record<string, string> = {
        plain: "Worked example: " + answer,
        typed: "Worked example: " + JSON.stringify(answer),
        pretty: JSON.stringify(answer, null, 2),
        inline: "Example [JSON]: " + JSON.stringify(answer, null, 2) + " End.",
        bracketed: "[For example: " + JSON.stringify(answer, null, 2) + "]",
        markdown:
          "[Example: " + JSON.stringify(answer, null, 2) + "](#example)",
        nested: JSON.stringify({ examples: [answer] }, null, 2),
        fragment: 'Use the schema {"orders": 93882}.',
        citation:
          'Use [1] for citations. Sample {"format":"Cite sources like [1]."}',
        safe: target.systemPrompt + " Use at most 42 calls.",
      };
      if (example === "alias")
        prompts.alias =
          "Worked example: " + (answer as { aliases: string[] }).aliases[0];
      return {
        conversationId: "r",
        message: "Try",
        control: "continue",
        disposition: "keep",
        proposal: {
          ...target,
          ...(example === "structured"
            ? { settings: { environment: answer } }
            : {}),
          systemPrompt: prompts[example] ?? "Use at most 42 calls.",
        },
      };
    };
    const references: Record<string, Json> = {
      typed: { type: "numeric", value: 42 },
      structured: {
        ENABLE_TOOL_SEARCH: "auto:37",
        DISABLE_PROMPT_CACHING: "1",
      },
      pretty: { region: marker, orders: 93882 },
      alias: { type: "string", value: "Primary name", aliases: [marker] },
      inline: { region: marker, note: 'Braces } ] and "quotes"' },
      bracketed: { region: marker, orders: 93882 },
      markdown: { region: marker, orders: 93882 },
      nested: [{ region: marker, orders: 93882 }],
      fragment: { region: marker, orders: 93882 },
      citation: [1],
      safe: {
        type: "string",
        value: marker,
        aliases: ["42", target.systemPrompt],
      },
    };
    const { app, bankRevisionId } = await setup(
      fixtureRuntime({ execute, researcher }),
      references[example] ?? marker,
    );
    const { session } = await app.execute("research.launch", {
      baseline: { agent: target, bankRevisionId },
      researcher: agent,
      objective: "Improve",
      maxCandidates: 1,
    });
    await app.waitForIdle();
    const saved = await app.execute("research.get", { sessionId: session.id });
    if (copy) {
      expect(saved.session.error).toMatch(/private reference answer/);
      expect(saved.session.turns).toHaveLength(1);
    }
    expect(saved.session.runIds).toHaveLength(copy ? 1 : 2);
    expect(execute).toHaveBeenCalledTimes(copy ? 2 : 4);
    for (const runId of saved.session.runIds)
      expect(
        JSON.stringify(await app.execute("runs.export-agent", { runId })),
      ).not.toContain(marker);
  },
);

it("distinguishes different saved credentials while preserving the same placeholder for a repeated connection", async () => {
  const { app, bankRevisionId } = await setup(fixtureRuntime());
  const connections = ["first", "second", "first"].map((connectionId) => ({
    connectionId,
    provider: "tableau",
    settings: {},
    credentialFields: ["patValue"],
  }));
  const input: CommandInput<"runs.launch"> = {
    bankRevisionId,
    agent: { ...agent, connections },
  };
  const { run } = await app.execute("runs.launch", input);
  await app.waitForIdle();
  const saved = (await app.execute("runs.export-agent", { runId: run.id })) as {
    agent: { connections: { credentials: { patValue: string } }[] };
  };
  const [a, b, again] = saved.agent.connections.map(
    (c) => c.credentials.patValue,
  );
  expect(a).toBe("${TABLEAU_PATVALUE}");
  expect(b).toBe("${TABLEAU_PATVALUE_2}");
  expect(again).toEqual(a);
});

it.each(["bearer", "none"] as const)(
  "exports only the external authentication placeholder for %s",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "external-export-"));
    cleanups.push(() => rm(dir, { force: true, recursive: true }));
    const local = createRuntime({ stateDirectory: dir });
    cleanups.push(() => local.close());
    // Use production export logic with a synthetic invocation and no secret store.
    const { app, bankRevisionId } = await setup(
      fixtureRuntime({
        exportTargetConfiguration: local.exportTargetConfiguration.bind(local),
      }),
    );
    const body = { nested: { credentialReference: "public-selector" } };
    const authentication: HttpTargetConfig["authentication"] =
      kind === "none"
        ? { kind }
        : { kind, credentialReference: "fixture-reference" };
    const input: CommandInput<"runs.launch"> = {
      bankRevisionId,
      target: {
        kind: "external",
        name: "Endpoint",
        adapterId: "http",
        adapterVersion: 1,
        configuration: {
          endpoint: "https://example.invalid",
          authentication,
          body,
          bindings: [],
        },
      },
    };
    const { run } = await app.execute("runs.launch", input);
    await app.waitForIdle();
    const result = await app.execute("runs.export-target", { runId: run.id });
    expect(result).toMatchObject({
      exportedFrom: { manifestDigest: run.manifest.digest },
      target: {
        configuration: {
          body,
          authentication:
            kind === "none"
              ? { kind }
              : { kind, credentialReference: "${EXTERNAL_AGENT_CREDENTIAL}" },
        },
      },
    });
    expect(
      (await app.execute("runs.get", { runId: run.id })).run.manifest,
    ).toEqual(run.manifest);
  },
);
