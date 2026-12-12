import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { targetFixture } from "../fixtures/runtime-targets.js";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConfig,
  BankRevision,
  Json,
  RunView,
  RuntimePort,
} from "../../src/contracts.js";
import { createApplication } from "../../src/application/application.js";
import { startServer } from "../../src/server.js";
import { runCli } from "../../src/cli.js";
import { commandSchemas } from "../../src/contracts.js";

// Server imports build the discovery catalog before the first test starts.
const startupWarn = vi.hoisted(() => vi.spyOn(console, "warn"));
const startupWarnings = startupWarn.mock.calls.slice();
startupWarn.mockRestore();

const executeFile = promisify(execFile);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-transport-"));
  cleanups.push(() => rm(dataDirectory, { recursive: true, force: true }));
  let site = "original-site";
  let executions = 0;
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
      throw new Error("Unused test operation");
    },
    deleteConnection: async () => {},
    testConnection: async () => ({ ok: true, message: "Test connection" }),
    ...targetFixture,
    resolveAgent: async (agent) => ({
      ...structuredClone(agent),
      connections: agent.connections.map((binding) => ({
        ...binding,
        settings: { site },
        credentialFields: ["token"],
      })),
    }),
    execute: async (input) => {
      expect(input.question).not.toHaveProperty("expected");
      executions++;
      input.onEvent({
        type: "tool.started",
        message: "Fixture query started.",
      });
      return {
        answer: 42,
        text: "42",
        usage: { inputTokens: 12, outputTokens: 3 },
      };
    },
    judge: async () => {
      throw new Error("A disabled judge must not run");
    },
    researcher: async () => {
      throw new Error("Unused test operation");
    },
  };
  const application = await createApplication({ dataDirectory, runtime });
  const server = await startServer({ application, port: 0, host: "127.0.0.1" });
  cleanups.push(() => server.close());
  async function request(operation: string, input: unknown) {
    const response = await fetch(`${server.url}/api/commands/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return { response, body: (await response.json()) as unknown };
  }
  async function cli(operation: string, input: unknown) {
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
      { windowsHide: true, timeout: 15_000 },
    );
    return JSON.parse(output.stdout) as unknown;
  }
  return {
    dataDirectory,
    application,
    server,
    request,
    cli,
    executions: () => executions,
    editConnection: () => {
      site = "edited-site";
    },
  };
}

const agent: AgentConfig = {
  harness: "codex",
  model: "fixture-model",
  systemPrompt: "Use approved tools and return the answer.",
  settings: { temperature: 0.2, maxTurns: 6 },
  tools: ["query-datasource"],
  connections: [
    {
      connectionId: "fixture-connection",
      provider: "tableau",
      settings: {},
      credentialFields: [],
    },
  ],
};

describe("agent and browser application parity", () => {
  it("accepts UTF-8 BOM JSON from Windows files and HTTP clients", async () => {
    const app = await fixture();
    const path = join(app.dataDirectory, "windows-input.json");
    await writeFile(path, "\uFEFF{}", "utf8");
    const output = await executeFile(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve("src/cli.ts"),
        "workspace.get",
        "--url",
        app.server.url,
        "--file",
        path,
      ],
      { windowsHide: true, timeout: 15_000 },
    );
    expect(JSON.parse(output.stdout)).toHaveProperty("banks");
    const response = await fetch(
      `${app.server.url}/api/commands/workspace.get`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "\uFEFF{}",
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("banks");
  });
  it("grades a natural JSON answer against typed expectations without exposing gold", async () => {
    const app = await fixture();
    const created = await app.request("banks.create", {
      name: "Typed answer acceptance",
      questions: [
        {
          id: "q1",
          text: "What is six times seven?",
          expected: { type: "numeric", value: 42 },
        },
      ],
    });
    const bank = created.body as BankRevision;
    const launched = await app.request("runs.launch", {
      bankRevisionId: bank.id,
      agent,
    });
    const runId = (launched.body as RunView).run.id;
    await app.application.waitForIdle();
    const finished = (await app.request("runs.get", { runId })).body as RunView;
    expect(finished.scoreSets[0]?.assessments[0]?.deterministic.status).toBe(
      "correct",
    );
    expect(app.executions()).toBe(1);
  });
  it("launches once across HTTP and CLI and exports the exact frozen agent", async () => {
    const app = await fixture();
    const created = await app.request("banks.create", {
      name: "Transport acceptance",
      questions: [{ id: "q1", text: "Return the count.", expected: 42 }],
    });
    expect(created.response.ok).toBe(true);
    const bank = created.body as BankRevision;
    const input = {
      bankRevisionId: bank.id,
      agent,
      repetitions: 2,
      idempotencyKey: "transport-acceptance",
    };
    const launched = await app.request("runs.launch", input);
    expect(launched.response.ok).toBe(true);
    const first = launched.body as RunView;
    const repeated = (await app.cli("runs.launch", input)) as RunView;
    expect(repeated.run.id).toBe(first.run.id);
    await app.application.waitForIdle();
    const saved = (await app.cli("runs.get", {
      runId: first.run.id,
    })) as RunView;
    expect(saved.run.status).toBe("completed");
    expect(saved.results).toHaveLength(2);
    expect(app.executions()).toBe(2);
    app.editConnection();
    const exported = (await app.cli("runs.export-agent", {
      runId: first.run.id,
    })) as {
      agent: AgentConfig & {
        connections: Array<{
          credentials: Record<string, string>;
          settings: Record<string, Json>;
        }>;
      };
    };
    expect(exported.agent.systemPrompt).toBe(agent.systemPrompt);
    expect(exported.agent.settings).toEqual(agent.settings);
    expect(exported.agent.tools).toEqual(agent.tools);
    expect(exported.agent.connections[0]?.settings.site).toBe("original-site");
    expect(exported.agent.connections[0]?.credentials.token).toContain("${");
    expect(JSON.stringify(exported)).not.toContain("expected");
    const conflict = await app.request("runs.launch", {
      ...input,
      repetitions: 3,
    });
    expect(conflict.response.ok).toBe(false);
    expect(conflict.body).toHaveProperty("error.code");
  }, 30_000);

  it("returns machine-readable validation failures and rejects foreign browser origins", async () => {
    const app = await fixture();
    const invalid = await app.request("runs.launch", { agent });
    expect(invalid.response.status).toBeGreaterThanOrEqual(400);
    expect(invalid.body).toHaveProperty("error.code");
    const foreign = await fetch(`${app.server.url}/api/commands/banks.create`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://untrusted.invalid",
      },
      body: JSON.stringify({
        name: "Must not be created",
        questions: [{ id: "q", text: "q", expected: 1 }],
      }),
    });
    expect(foreign.status).toBe(403);
  });
});

it("discovers every operation repeatedly without recursive conversion warnings", async () => {
  expect(startupWarnings).toEqual([]);
  const { server } = await fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const discover = () => runCli(["discover", "--url", server.url]);
    const data = (await discover()) as {
      operations: { name: string; inputSchema: unknown }[];
    };
    expect(await discover()).toEqual(data);
    expect(data.operations.map((entry) => entry.name)).toEqual(
      Object.keys(commandSchemas),
    );
    expect(
      data.operations.find((entry) => entry.name === "banks.create")
        ?.inputSchema,
    ).toMatchObject({
      properties: {
        questions: {
          items: { required: expect.arrayContaining(["expected"]) },
        },
      },
    });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("checks the target list input against its published schema", async () => {
  const { request } = await fixture();
  expect((await request("targets.list", {})).body).toEqual([]);
  expect(
    (await request("targets.list", { filter: "ignored" })).response.status,
  ).toBe(400);
});

it("rejects invalid UTF-8 and overflowing reference values before publication", async () => {
  const { server, dataDirectory, application } = await fixture();
  const path = join(dataDirectory, "invalid.json");
  const invalid = Buffer.concat([
    Buffer.from(
      '{"name":"bank","questions":[{"id":"q","text":"q","expected":"',
    ),
    Buffer.from([0xe9]),
    Buffer.from('"}]}'),
  ]);
  await writeFile(path, invalid);
  const result = await fetch(server.url + "/api/commands/banks.create", {
    method: "POST",
    body: invalid,
  });
  expect.soft(result.status).toBe(400);
  await expect
    .soft(runCli(["banks.create", "--url", server.url, "--file", path]))
    .rejects.toThrow(/UTF-8/);
  await expect
    .soft(
      runCli([
        "banks.create",
        "--url",
        server.url,
        "--json",
        '{"name":"bank","questions":[{"id":"q","text":"q","expected":[1e999]}]}',
      ]),
    )
    .rejects.toThrow(/finite/);
  expect((await application.execute("workspace.get", {})).banks).toEqual([]);
});

it("retires oversized uploads and accepts the next command", async () => {
  const { server } = await fixture();
  const post = (size: number) =>
    fetch(server.url + "/api/commands/workspace.get", {
      method: "POST",
      body: "{}".padEnd(size),
    });
  const boundary = await post(8_000_000);
  expect(await boundary.json()).toHaveProperty("banks");
  const over = await post(9_000_000);
  expect(over.status).toBe(400);
  expect(await over.json()).toHaveProperty("error.code", "body_limit");
  expect(over.headers.get("connection")).toBe("close");
  expect(await (await post(2)).json()).toHaveProperty("banks");
});

it("distinguishes bad encoding, unknown routes and missing assets", async () => {
  const { server, request } = await fixture();
  const bank = (
    await request("banks.create", {
      name: "bank",
      questions: [{ id: "q", text: "q", expected: 42 }],
    })
  ).body as BankRevision;
  const { run } = (
    await request("runs.launch", { bankRevisionId: bank.id, agent })
  ).body as RunView;
  const events = server.url + "/api/runs/" + run.id;
  expect((await fetch(events + "/events")).status).toBe(200);
  expect.soft((await fetch(events + "/other/events")).status).toBe(404);
  expect.soft((await request("%ZZ", {})).response.status).toBe(400);
  expect.soft((await fetch(server.url + "/%ZZ")).status).toBe(400);
  expect
    .soft((await fetch(server.url + "/assets/missing-bundle.js")).status)
    .toBe(404);
});

it("advertises a usable IPv6 loopback URL where supported", async ({
  skip,
}) => {
  const { application } = await fixture();
  const ipv6 = await startServer({ application, host: "::1", port: 0 }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")
        return undefined;
      throw error;
    },
  );
  if (!ipv6) return skip();
  cleanups.push(() => ipv6.close());
  expect(await runCli(["workspace.get", "--url", ipv6.url])).toHaveProperty(
    "banks",
  );
});

it("all server close calls share cleanup failures", async () => {
  const { application } = await fixture();
  const failure = new Error("fixture cleanup failed");
  const server = await startServer({
    port: 0,
    application: {
      ...application,
      close: async () => {
        throw failure;
      },
    },
  });
  const both = await Promise.allSettled([server.close(), server.close()]);
  expect(both).toEqual(Array(2).fill({ status: "rejected", reason: failure }));
  await expect(server.close()).rejects.toBe(failure);
});

it("publishes defaults only for settings the engine fills when omitted", async () => {
  const { server } = await fixture();
  const { operations } = (await runCli(["discover", "--url", server.url])) as {
    operations: { name: string; inputSchema: unknown }[];
  };
  const schema = (name: string) =>
    operations.find((entry) => entry.name === name)!.inputSchema;
  const overrides =
    "properties.questionOverrides.additionalProperties.properties";
  for (const [name, key] of [
    ["banks.create", "evaluator"],
    ["evaluators.draft", "settings"],
  ] as const) {
    const path = "properties." + key;
    const settings = schema(name);
    expect(settings).toHaveProperty(
      path + ".properties.absoluteTolerance.default",
      0.000001,
    );
    const override = path + "." + overrides;
    expect(settings).toHaveProperty(override + ".absoluteTolerance", {
      type: "number",
      minimum: 0,
    });
    expect(settings).not.toHaveProperty(override + ".mode.default");
    expect(settings).toHaveProperty(
      override + ".collation.properties.locale.default",
      "en-US",
    );
  }
  const profile = schema("jev.profiles.publish");
  const answer =
    "properties.settings." + overrides + ".checks.properties.answer.properties";
  expect(profile).toHaveProperty(answer + ".instructions.type", "string");
  expect(profile).not.toHaveProperty(answer + ".instructions.default");
  expect(profile).not.toHaveProperty(
    answer + ".criteria.properties.acceptable.default",
  );
  expect(schema("runs.list")).toHaveProperty(
    "properties.offset.maximum",
    Number.MAX_SAFE_INTEGER,
  );
});

it("rejects unsafe list offsets before querying SQLite", async () => {
  const { request } = await fixture();
  expect(
    (await request("runs.list", { offset: Number.MAX_SAFE_INTEGER })).body,
  ).toEqual({ runs: [], total: 0, nextOffset: null });
  for (const offset of [Number.MAX_SAFE_INTEGER + 1, 1e19]) {
    const { response, body } = await request("runs.list", { offset });
    expect(response.status).toBe(400);
    expect(body).toHaveProperty("error.code", "invalid_input");
  }
});

it("rejects overflowing research weights before saving work or claiming the launch key", async () => {
  const { application, server, request, executions } = await fixture();
  const bank = await application.execute("banks.create", {
    name: "Weights",
    questions: [{ id: "q", text: "Q", expected: 42 }],
  });
  const launch = {
    baseline: { bankRevisionId: bank.id, agent },
    researcher: agent,
    objective: "Improve",
    objectiveMode: "weighted",
    objectiveMetrics: [
      { metric: "accuracy", direction: "maximize", weight: 0.5 },
    ],
    idempotencyKey: "weights",
  };
  const raw = JSON.stringify(launch).replace('"weight":0.5', '"weight":1e400');
  const response = await fetch(server.url + "/api/commands/research.launch", {
    method: "POST",
    body: raw,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toHaveProperty("error.code", "invalid_input");
  await expect(
    application.execute("research.launch", JSON.parse(raw)),
  ).rejects.toMatchObject({
    issues: [{ path: ["objectiveMetrics", 0, "weight"] }],
  });
  expect(await application.execute("workspace.get", {})).toMatchObject({
    runs: [],
    researchSessions: [],
  });
  expect(executions()).toBe(0);
  const corrected = await request("research.launch", launch);
  expect(corrected.response.status).toBe(200);
  await application.waitForIdle();
  expect(executions()).toBe(1);
});

it("prints a saved nested bank as one compact JSON record", async () => {
  const { server, dataDirectory, application } = await fixture();
  const path = join(dataDirectory, "nested.json");
  const expected = "[".repeat(100) + "0,1" + "]".repeat(100);
  await writeFile(
    path,
    '{"name":"nested","questions":[{"id":"q","text":"q","expected":' +
      expected +
      "}]}",
  );
  const { stdout } = await executeFile(
    process.execPath,
    [
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "banks.create",
      "--url",
      server.url,
      "--file",
      path,
    ],
    { windowsHide: true, timeout: 15000 },
  );
  const saved = (await application.execute("workspace.get", {})).banks;
  expect(saved).toHaveLength(1);
  expect(JSON.parse(stdout)).toHaveProperty("id", saved[0]!.latestRevisionId);
  expect(stdout).toContain(expected);
  expect(stdout.trimEnd()).not.toContain("\n");
});

it("sends an in-limit bank without expanding exact exponent notation", async () => {
  const { server, dataDirectory } = await fixture();
  const path = join(dataDirectory, "exponents.json");
  const expected = "1e20,".repeat(363999) + "1e20";
  const input =
    '{"name":"bank","questions":[{"id":"q","text":"q","expected":[' +
    expected +
    "]}]}";
  await writeFile(path, input);
  const result = (await runCli([
    "banks.create",
    "--url",
    server.url,
    "--file",
    path,
  ])) as BankRevision;
  const values = result.questions[0]!.expected;
  expect(values).toHaveLength(364000);
  expect(values).toHaveProperty("363999", 1e20);
}, 15000);

it("still compacts large whitespace-padded CLI files", async () => {
  const { server, dataDirectory } = await fixture();
  const path = join(dataDirectory, "padded.json");
  await writeFile(path, " ".repeat(8_000_000) + "{}");
  expect(
    await runCli(["workspace.get", "--url", server.url, "--file", path]),
  ).toHaveProperty("banks");
});

async function discoveredValidator(
  url: string,
  name: keyof typeof commandSchemas,
) {
  const { operations } = (await runCli(["discover", "--url", url])) as {
    operations: { name: string; inputSchema: object }[];
  };
  return new AjvJsonSchemaValidator().getValidator(
    operations.find((entry) => entry.name === name)!.inputSchema,
  );
}

it("publishes the comparison ID and score selection constraints", async () => {
  const { server, request } = await fixture();
  const validate = await discoveredValidator(server.url, "runs.compare");
  const runIds = ["one", "two"];
  const expectedPassIds = { one: null, two: "pass" };
  const evaluatorRevisionId = "evaluator";
  for (const input of [
    { runIds },
    { runIds, expectedPassIds },
    { runIds, evaluatorRevisionId },
  ]) {
    expect(validate(input).valid).toBe(true);
  }
  for (const input of [
    { runIds: ["one", "one"] },
    { runIds, expectedPassIds, evaluatorRevisionId },
  ]) {
    expect((await request("runs.compare", input)).body).toHaveProperty(
      "error.code",
      "invalid_input",
    );
    expect.soft(validate(input).valid).toBe(false);
  }
});

it("publishes external deadlines and managed-only research without narrowing managed launches", async () => {
  const { server, application, request, executions } = await fixture();
  const { id: bankRevisionId } = await application.execute("banks.create", {
    name: "Targets",
    questions: [{ id: "q", text: "Q", expected: 1 }],
  });
  const external = {
    bankRevisionId,
    target: {
      kind: "external",
      adapterId: "fixture",
      adapterVersion: 1,
      name: "Fixture",
      configuration: {},
    },
  };
  const launch = await discoveredValidator(server.url, "runs.launch");
  const research = await discoveredValidator(server.url, "research.launch");
  const session = { researcher: agent, objective: "Improve" };
  expect(launch(external).valid).toBe(true);
  for (const timeoutMs of [1000, 600000]) {
    expect(launch({ ...external, limits: { timeoutMs } }).valid).toBe(true);
  }
  for (const timeoutMs of [500, 600001]) {
    const input = { ...external, limits: { timeoutMs } };
    expect((await request("runs.launch", input)).body).toHaveProperty(
      "error.code",
      "invalid_input",
    );
    expect.soft(launch(input).valid).toBe(false);
  }
  const invalid = { ...session, baseline: external };
  expect((await request("research.launch", invalid)).body).toHaveProperty(
    "error.code",
    "invalid_input",
  );
  expect.soft(research(invalid).valid).toBe(false);
  for (const target of [{ agent }, { target: { kind: "managed", agent } }]) {
    const baseline = { bankRevisionId, ...target, limits: { timeoutMs: 500 } };
    expect(launch(baseline).valid).toBe(true);
    expect(research({ ...session, baseline }).valid).toBe(true);
  }
  expect(executions()).toBe(0);
});
