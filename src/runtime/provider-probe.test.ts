import { supportedVersion } from "../../tests/fixtures/harness-version.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createApplication } from "../application/application.js";
import { ConnectionGate } from "./connection-gate.js";
import { createRuntime } from "./index.js";

import type { ProcessSpec } from "./process-supervisor.js";

const { recover, run } = vi.hoisted(() => ({
  recover: vi.fn(async () => ({ recovered: 0 })),
  run: vi.fn<(spec: ProcessSpec) => Promise<unknown>>(),
}));

vi.mock("./platform.js", () => ({
  createPlatformServices: () => {
    const secrets = new Map<string, string>();
    return {
      initialize: async () => undefined,
      supervisor: {
        recover,
        run,
        close: async () => undefined,
      },
      secrets: {
        allocate: async () => randomUUID(),
        owns: async (id: string) => secrets.has(id),
        read: async (id: string) => secrets.get(id),
        write: async (id: string, value: string) => {
          secrets.set(id, value);
        },
        delete: async (id: string) => {
          secrets.delete(id);
        },
      },
    };
  },
}));

let directory: string;
let runtime: ReturnType<typeof createRuntime>;
const fetchProbe = vi.fn<typeof fetch>();
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "aeh-provider-probe-"));
  runtime = createRuntime({ stateDirectory: directory });
  vi.stubGlobal("fetch", fetchProbe);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  run.mockReset();
  fetchProbe.mockReset();
  await runtime.close();
  await rm(directory, { recursive: true, force: true });
});

it("reports valid Bedrock configuration without claiming remote authentication or calling a model", async () => {
  const connection = await runtime.saveConnection({
    name: "Bedrock",
    provider: "amazon-bedrock",
    settings: { region: "us-east-1", authMode: "bearer" },
    credentials: { apiKey: "fixture-secret" },
  });
  const result = await runtime.testConnection(connection.id);
  expect(result.ok).toBe(true);
  expect(result.message).toContain("configuration is valid");
  expect(result.message).toContain("Credentials are verified only when a run");
  expect(result.resources).toMatchObject({
    models: [],
    modelDiscovery: "unavailable",
    credentialsVerified: false,
  });
  expect(fetchProbe).not.toHaveBeenCalled();
});

it("checks HTTP catalogs without initializing the process supervisor", async () => {
  const connection = await runtime.saveConnection({
    name: "Jev",
    provider: "typesafe",
    settings: {},
    credentials: { apiKey: "fixture-key" },
  });
  fetchProbe.mockResolvedValueOnce(Response.json({ models: [] }));
  expect((await runtime.testConnection(connection.id)).ok).toBe(true);
  expect(recover).not.toHaveBeenCalled();
});

it("rejects malformed or credential-bearing catalogs without exposing gateway details", async () => {
  const apiKey = "fixture-key";
  const { id } = await runtime.saveConnection({
    name: "test",
    provider: "openai",
    settings: {},
    credentials: { apiKey },
  });
  for (const body of [
    { error: "denied" },
    { error: "denied", data: [] },
    { data: [{ id: " " }] },
    { data: [{ id: "valid", name: apiKey }] },
    { data: [{ id: apiKey }] },
  ]) {
    fetchProbe.mockResolvedValueOnce(Response.json(body));
    const result = await runtime.testConnection(id);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(apiKey);
  }
  fetchProbe.mockRejectedValueOnce(new Error("invalid header " + apiKey));
  const failed = await runtime.testConnection(id);
  expect(failed.ok).toBe(false);
  expect(JSON.stringify(failed)).not.toContain(apiKey);
  for (const data of [[], [{ id: "foo", display_name: "Foo" }]]) {
    fetchProbe.mockResolvedValueOnce(Response.json({ data }));
    expect(await runtime.testConnection(id)).toMatchObject({
      ok: true,
      resources: {
        models: data.length
          ? [{ id: "foo", name: "Foo", provider: "openai" }]
          : [],
      },
    });
  }
  expect(recover).not.toHaveBeenCalled();
});

const tableau = {
  name: "Tableau",
  provider: "tableau",
  settings: {
    server: "https://first.example",
    patName: "fixture",
    mcpCommand: process.execPath,
    mcpArgs: [],
  },
  credentials: { patValue: "fixture-first" },
};
it("cancels queued Tableau tests before another sign-in on shutdown", async () => {
  const app = await createApplication({ dataDirectory: directory, runtime });
  const gate = vi.spyOn(ConnectionGate.prototype, "acquire");
  let finish!: () => void;
  const held = new Promise<Response>((resolve) => {
    finish = () => resolve(new Response(null, { status: 403 }));
  });
  fetchProbe.mockReturnValue(held);
  try {
    const { id: connectionId } = await runtime.saveConnection(tableau);
    const first = app.execute("connections.test", { connectionId });
    await vi.waitFor(() => expect(fetchProbe).toHaveBeenCalledTimes(1));
    const queued = app.execute("connections.test", { connectionId });
    const settled = Promise.allSettled([first, queued]);
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(2));
    const closing = app.close();
    finish();
    await closing;
    expect(fetchProbe).toHaveBeenCalledTimes(1);
    expect(await settled).toMatchObject([
      { status: "fulfilled", value: { ok: false } },
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/shutting down/i),
        }),
      },
    ]);
  } finally {
    finish();
    gate.mockRestore();
    await app.close();
  }
});
it("rejects a site change before sending any Tableau request", async () => {
  const { id, provider, settings } = await runtime.saveConnection(tableau);
  await runtime.saveConnection({
    ...tableau,
    id,
    settings: { ...tableau.settings, site: "temporary" },
  });
  fetchProbe.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(
    runtime.testConnection(id, { provider, settings }),
  ).rejects.toThrow(/settings changed/i);
  expect(fetchProbe).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("rejects stale model discovery while allowing credential rotation and ID-only tests", async () => {
  const gateway = {
    name: "Gateway",
    provider: "openai",
    settings: { baseUrl: "https://one.invalid/v1" },
    credentials: { apiKey: "fixture-original" },
  };
  const { id, provider, settings } = await runtime.saveConnection(gateway);
  await runtime.saveConnection({
    ...gateway,
    id,
    settings: { baseUrl: "https://two.invalid/v1" },
  });
  fetchProbe.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(
    runtime.testConnection(id, { provider, settings }),
  ).rejects.toThrow(/settings changed/i);
  expect(fetchProbe).not.toHaveBeenCalled();
  fetchProbe.mockResolvedValueOnce(Response.json({ data: [] }));
  expect((await runtime.testConnection(id)).ok).toBe(true);
  await runtime.saveConnection({
    ...gateway,
    id,
    credentials: { apiKey: "fixture-rotated" },
  });
  fetchProbe.mockResolvedValueOnce(Response.json({ data: [] }));
  expect((await runtime.testConnection(id, { provider, settings })).ok).toBe(
    true,
  );
  expect(
    fetchProbe.mock.calls.map(([url]) => new URL(String(url)).host),
  ).toEqual(["two.invalid", "one.invalid"]);
});

it("stops before MCP on failed Tableau sign-out and never follows redirects", async () => {
  const { id } = await runtime.saveConnection(tableau);
  fetchProbe
    .mockResolvedValueOnce(Response.json({ credentials: { token: "session" } }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await runtime.testConnection(id)).toMatchObject({
    ok: false,
    message: expect.stringMatching(/sign.out/i),
  });
  expect(fetchProbe.mock.calls.map(([, init]) => init?.redirect)).toEqual([
    "error",
    "error",
  ]);
  expect(run).not.toHaveBeenCalled();
});
it("uses the admitted connection snapshot for both REST and MCP across an edit", async () => {
  const { id } = await runtime.saveConnection(tableau);
  fetchProbe
    .mockImplementationOnce(async () => {
      await runtime.saveConnection({
        ...tableau,
        id,
        settings: { ...tableau.settings, server: "https://second.example" },
        credentials: { patValue: "fixture-second" },
      });
      return Response.json({ credentials: { token: "session" } });
    })
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  run.mockImplementationOnce(async (spec) => {
    const write = (line: string) => {
      const request = JSON.parse(line);
      if (request.method === "tools/list")
        spec.onLine!(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              tools: [{ name: "lookup", inputSchema: { type: "object" } }],
            },
          }),
          write,
        );
    };
    spec.onLine!(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        },
      }),
      write,
    );
    if (!spec.signal!.aborted)
      await new Promise((resolve) =>
        spec.signal!.addEventListener("abort", resolve, { once: true }),
      );
    return { timedOut: false };
  });
  expect((await runtime.testConnection(id)).ok).toBe(true);
  expect(fetchProbe.mock.calls.map(([url]) => String(url))).toEqual([
    "https://first.example/api/3.22/auth/signin",
    "https://first.example/api/3.22/auth/signout",
  ]);
  expect(run.mock.calls[0]?.[0].env).toMatchObject({
    SERVER: tableau.settings.server,
    PAT_VALUE: tableau.credentials.patValue,
  });
});
it("rejects missing OpenCode model segments and unbound target tools before launch", async () => {
  const agent = {
    harness: "opencode",
    model: "openrouter/anthropic/model",
    connections: [],
    tools: [],
    settings: {},
    systemPrompt: "Answer",
  };
  for (const model of ["openai/", "/model", "openai/ "])
    await expect(runtime.resolveAgent({ ...agent, model })).rejects.toThrow(
      /provider/,
    );
  await expect(
    runtime.resolveTarget({
      kind: "managed",
      agent: { ...agent, tools: ["lookup"] },
    }),
  ).rejects.toThrow(/Tableau/);
  run.mockResolvedValueOnce(supportedVersion);
  expect((await runtime.resolveAgent(agent)).model).toBe(agent.model);
});

it.each([
  "paged",
  "error",
  "unsupported",
  "empty",
  "cycle",
  "no-tools",
  "sensitive",
])("validates the %s MCP catalog and closes discovery", async (scenario) => {
  const { id } = await runtime.saveConnection(tableau);
  fetchProbe
    .mockResolvedValueOnce(Response.json({ credentials: { token: "fixture" } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  let pages = 0,
    pingAnswered = false,
    closed = false;
  run.mockImplementationOnce(async (spec) => {
    const reply = (value: unknown) =>
      spec.onLine!(JSON.stringify(value), write);
    const write = (line: string) => {
      const r = JSON.parse(line);
      if (r.result && r.id === 1) pingAnswered = true;
      if (r.method !== "tools/list") return;
      pages++;
      if (scenario === "error") {
        reply({
          jsonrpc: "2.0",
          id: r.id,
          error: {
            code: -32000,
            message: "Rejected " + tableau.credentials.patValue,
          },
        });
        return;
      }
      if (scenario === "paged")
        reply({ jsonrpc: "1.0", id: r.id, result: { tools: [] } });
      const tool = {
        name: r.params.cursor ? "second" : "first",
        inputSchema: { type: "object" },
        _meta: {
          test: scenario === "sensitive" ? tableau.credentials.patValue : true,
        },
      };
      reply({
        jsonrpc: "2.0",
        id: r.id,
        result: {
          tools: scenario === "empty" ? [] : [tool],
          ...(scenario === "cycle" || (scenario === "paged" && pages === 1)
            ? { nextCursor: "more" }
            : {}),
        },
      });
    };
    reply({ jsonrpc: "2.0", id: 1, method: "ping" });
    reply({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion:
          scenario === "unsupported" ? "1900-01-01" : "2024-11-05",
        capabilities: scenario === "no-tools" ? {} : { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      },
    });
    // Yield to the request chain, then simulate expiration if the probe did not stop.
    await new Promise((resolve) => setImmediate(resolve));
    closed = spec.signal!.aborted;
    return { timedOut: !closed };
  });
  const response = await runtime.testConnection(id);
  expect(response.ok).toBe(scenario === "paged");
  expect(response.message).not.toMatch(/timed out|fixture-first/);
  expect(closed).toBe(true);
  expect(pingAnswered).toBe(true);
  if (scenario === "paged")
    expect(response.tools).toMatchObject([
      { name: "first", _meta: { test: true } },
      { name: "second" },
    ]);
  if (scenario === "cycle") expect(pages).toBe(2);
  if (scenario === "unsupported" || scenario === "no-tools")
    expect(pages).toBe(0);
});

it.each([
  ["claude", "example", "2.1.247", "2.1.248"],
  ["opencode", "anthropic/example", "2.3.1", "2.3.2"],
  ["claude", "example", "2.1.248-rc.1 (Claude Code)", "2.1.248"],
  ["opencode", "anthropic/example", "opencode v2.3.2-beta.1", "2.3.2"],
])(
  "enforces the %s minimum at resolution and on changed installations (%#)",
  async (harness, model, old, current) => {
    const agent = {
      harness,
      model,
      tools: [],
      connections: [],
      settings: {},
      systemPrompt: "",
    };
    run.mockResolvedValue({ exitCode: 0, stdout: old });
    await expect(
      runtime.resolveTarget({ kind: "managed", agent }),
    ).rejects.toMatchObject({
      code: "configuration_error",
      message: expect.stringContaining(current),
    });
    run.mockResolvedValueOnce({ exitCode: 0, stdout: current });
    const { target } = await runtime.resolveTarget({ kind: "managed", agent });
    await expect(
      runtime.execute({
        target,
        runId: "run",
        attemptId: "attempt",
        repetition: 1,
        question: { id: "q", text: "Test", tags: [] },
        signal: new AbortController().signal,
        timeoutMs: 5000,
        maxOutputBytes: 10000,
        checkpoint: async () => {},
        onEvent() {},
        artifactDirectory: directory,
      }),
    ).rejects.toMatchObject({
      code: "configuration_error",
      message: expect.stringContaining(current),
      executionFailure: {
        category: "configuration",
        retrySafety: "not-started",
      },
    });
    expect(
      run.mock.calls.map(([spec]) => [spec.executable, ...spec.args]),
    ).toEqual(Array(3).fill([harness, "--version"]));
  },
);

it.each([
  ["claude", "2.1.248+build.4 (Claude Code)"],
  ["opencode", "opencode v2.3.2+local-build"],
  ["opencode", "opencode v2.3.3-rc.1+build.4"],
])(
  "accepts %s version %s above or equal to the stable minimum",
  async (harness, stdout) => {
    run.mockResolvedValueOnce({ exitCode: 0, stdout });
    await expect(
      runtime.resolveAgent({
        harness,
        model: "anthropic/example",
        tools: [],
        connections: [],
        settings: {},
        systemPrompt: "",
      }),
    ).resolves.toMatchObject({ harness });
  },
);

it("rejects a blank model ID without starting local processes", async () => {
  await expect(
    runtime.resolveAgent({
      harness: "claude",
      model: " \t ",
      tools: [],
      connections: [],
      settings: {},
      systemPrompt: "",
    }),
  ).rejects.toMatchObject({
    code: "configuration_error",
    message: expect.stringMatching(/model/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it.each(["complete", "cycle", "invalid", "missing", "rejected"] as const)(
  "checks the %s Anthropic catalog across pages",
  async (scenario) => {
    const { id } = await runtime.saveConnection({
      name: "Gateway",
      provider: "anthropic",
      settings: { baseUrl: "https://gateway.example/v1" },
      credentials: { apiKey: "fixture-key" },
    });
    const page = {
      data: [{ id: "first/id" }],
      has_more: true,
      last_id: "first/id",
    };
    const secondPage = {
      complete: Response.json({ data: [{ id: "last" }], has_more: false }),
      cycle: Response.json(page),
      invalid: Response.json({ data: [{ id: "fixture-key" }] }),
      missing: Response.json({ data: [], has_more: true }),
      rejected: new Response(null, { status: 503 }),
    };
    fetchProbe.mockResolvedValueOnce(Response.json(page));
    fetchProbe.mockResolvedValueOnce(secondPage[scenario]);
    const result = await runtime.testConnection(id);
    expect(result.ok).toBe(scenario === "complete");
    expect(JSON.stringify(result)).not.toContain("fixture-key");
    if (scenario === "complete")
      expect(result.resources).toMatchObject({
        models: [{ id: "first/id" }, { id: "last" }],
      });
    else expect(result.resources).toBeUndefined();
    expect(fetchProbe.mock.calls.map(([url]) => String(url))).toEqual([
      "https://gateway.example/v1/models",
      "https://gateway.example/v1/models?after_id=first%2Fid",
    ]);
    expect(fetchProbe.mock.calls[1]?.[1]?.redirect).toBe("error");
    expect(fetchProbe.mock.calls[1]?.[1]?.signal).toBe(
      fetchProbe.mock.calls[0]?.[1]?.signal,
    );
  },
);

it.each(["bytes", "pages"])(
  "bounds aggregate catalog %s without publishing a partial listing",
  async (limit) => {
    const { id } = await runtime.saveConnection({
      name: "Gateway",
      provider: "anthropic",
      settings: {},
      credentials: { apiKey: "fixture-key" },
    });
    let calls = 0;
    fetchProbe.mockImplementation(async () => {
      const model = "page-" + ++calls;
      return Response.json({
        data: [{ id: model }],
        has_more: true,
        last_id: model,
        padding: limit === "bytes" ? " ".repeat(2 * 1024 * 1024) : undefined,
      });
    });
    const result = await runtime.testConnection(id);
    expect(result.ok).toBe(false);
    expect(result.resources).toBeUndefined();
    expect(calls).toBe(limit === "bytes" ? 2 : 21);
  },
);
