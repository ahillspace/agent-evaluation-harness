import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConnectionService } from "./connections.js";
import { buildHarnessCommand } from "./harness.js";
import {
  createWindowsSecretStore,
  decryptWindowsCredential,
} from "./secrets/windows.js";
import { SecretStoreError, type SecretStore } from "./secrets/store.js";
import { migrateConnections } from "./connection-migration.js";
import { ConnectionStorage } from "./connection-storage.js";
import { randomUUID } from "node:crypto";
import { JevClassifier } from "./jev.js";
import { setTimeout as delay } from "node:timers/promises";

class MemorySecrets implements SecretStore {
  readonly values = new Map<string, string>();
  readonly prefix = randomUUID();
  failWrite = false;
  failDelete = false;
  async allocate() {
    return `${this.prefix}:${randomUUID()}`;
  }
  async owns(reference: string) {
    return reference.startsWith(`${this.prefix}:`);
  }
  async read(reference: string) {
    const value = this.values.get(reference);
    if (value === undefined)
      throw new SecretStoreError("missing", "Missing credential.");
    return value;
  }
  async write(reference: string, value: string) {
    this.values.set(reference, value);
    if (this.failWrite) throw new Error("Interrupted write.");
  }
  async delete(reference: string) {
    if (this.failDelete) throw new Error("Credential store unavailable.");
    this.values.delete(reference);
  }
}
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-connection-test-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const secrets = new MemorySecrets();
  return {
    directory,
    secrets,
    service: new ConnectionService(directory, secrets),
    storage: new ConnectionStorage(directory),
  };
}

const gateway = {
  name: "Gateway",
  provider: "anthropic",
  settings: { baseUrl: "https://a.example", authMode: "bearer" },
  credentials: { apiKey: "first-key" },
};
const tableau = {
  name: "Tableau",
  provider: "tableau",
  settings: {
    server: "https://tableau.example",
    patName: "team",
    mcpCommand: process.execPath,
    mcpArgs: ["server.js"],
  },
  credentials: { patValue: "fixture-pat" },
};
const binding = (saved: { id: string; provider: string }) => ({
  connectionId: saved.id,
  provider: saved.provider,
  settings: {},
  credentialFields: [],
});

it("rejects changed destinations on edit, reuse and execution but allows key rotation", async () => {
  const { service } = await fixture();
  const saved = await service.save(gateway);
  const frozen = await service.freeze(binding(saved));
  const settings = { ...gateway.settings, baseUrl: "https://b.example" };
  await expect(service.save({ ...saved, settings })).rejects.toThrow(
    /credential/i,
  );
  await expect(
    service.save({
      ...saved,
      settings: { ...gateway.settings, authMode: "api-key" },
    }),
  ).rejects.toThrow(/credential/i);
  await expect(service.freeze({ ...frozen, settings })).rejects.toThrow(
    /connection/i,
  );
  await service.save({ ...saved, name: "Renamed" });
  await service.save({ ...saved, credentials: { apiKey: "second-key" } });
  expect(
    (await service.materialize([frozen], [])).env.ANTHROPIC_AUTH_TOKEN,
  ).toBe("second-key");
  await service.save({
    ...saved,
    settings,
    credentials: { apiKey: "third-key" },
  });
  await expect(service.freeze(frozen)).rejects.toThrow(/connection/i);
  await expect(service.materialize([frozen], [])).rejects.toThrow(
    /connection/i,
  );
  const fresh = await service.freeze(binding(saved));
  expect((await service.materialize([fresh], [])).env).toEqual({
    ANTHROPIC_AUTH_TOKEN: "third-key",
    ANTHROPIC_BASE_URL: "https://b.example",
  });
});

it.each(["openai", "anthropic", "openrouter"])(
  "pins a legacy %s connection's default mode when selected from the catalog",
  async (provider) => {
    const { service, storage } = await fixture();
    const saved = await service.save({ ...gateway, provider, settings: {} });
    const file = await storage.read();
    file.records[0]!.settings = {};
    await storage.write(file);

    const [listed] = await service.list();
    const selected = { ...binding(saved), settings: listed!.settings };
    await expect(service.freeze(selected)).resolves.toMatchObject({
      settings: { authMode: "api-key" },
    });
    expect(await storage.read()).toEqual(file);
    await service.save({
      ...saved,
      settings: { authMode: "bearer" },
      credentials: { apiKey: "replacement-key" },
    });
    await expect(service.freeze(selected)).rejects.toThrow(/settings changed/i);
  },
);

it("binds Tableau launch arguments and passes exact selected tool IDs", async () => {
  const { service } = await fixture();
  const saved = await service.save(tableau);
  const frozen = await service.freeze(binding(saved));
  for (const settings of [
    { ...tableau.settings, mcpArgs: ["different.js"] },
    { ...tableau.settings, mcpCommand: "different" },
  ]) {
    await expect(service.freeze({ ...frozen, settings })).rejects.toThrow(
      /connection/i,
    );
  }
  const names = ["tableau_lookup", "tableau.query"];
  const material = await service.materialize([frozen], names);
  expect(material.mcp[0]?.tools).toEqual(names);
  expect(material.mcp[0]?.env.INCLUDE_TOOLS).toBe(names.join(","));
  const snapshot = await service.snapshot(saved.id);
  await service.save({ ...saved, credentials: { patValue: "rotated-pat" } });
  const probe = service.tableauProbe(snapshot.connection, snapshot.secrets);
  expect(probe.env.PAT_VALUE).toBe(tableau.credentials.patValue);
  expect(probe.env).not.toHaveProperty("INCLUDE_TOOLS");
});

it.each([
  { selection: [], names: [] },
  { selection: ["*"], names: ["*"] },
  { selection: ["tableau.*"], names: ["*"] },
  { selection: ["tableau_lookup"], names: ["tableau_lookup"] },
  { selection: ["*", "tableau.query", "tableau.*"], names: ["tableau.query"] },
  {
    selection: ["tableau.query", "tableau_lookup", "*"],
    names: ["tableau.query", "tableau_lookup"],
  },
])(
  "grants Claude and Codex only the selected Tableau tools for $selection",
  async ({ selection, names }) => {
    const { service } = await fixture();
    const frozen = await service.freeze(binding(await service.save(tableau)));
    const { mcp } = await service.materialize([frozen], selection);
    expect(mcp).toHaveLength(selection.length ? 1 : 0);
    const selected = names.filter((name) => name !== "*");
    expect(mcp[0]?.env.INCLUDE_TOOLS).toBe(selected.join(",") || undefined);
    const input = {
      agent: {
        harness: "claude",
        model: "fixture",
        systemPrompt: "Test",
        settings: {},
        connections: [frozen],
        tools: selection,
      },
      cwd: "/isolated",
      prompt: "Test",
      role: "target" as const,
      mcp,
      timeoutMs: 5000,
    };
    const { args } = buildHarnessCommand(input);
    expect(args[args.indexOf("--allowedTools") + 1]?.split(",")).toEqual([
      ...names.map((name) => `mcp__tableau__${name.replaceAll(".", "_")}`),
      "mcp__answer__submit_answer",
    ]);
    const codex = buildHarnessCommand({
      ...input,
      agent: { ...input.agent, harness: "codex" },
      codexCatalogPath: "/isolated/catalog.json",
    });
    const overrides = codex.args.filter((arg) =>
      /^mcp_servers\.tableau\.(enabled_tools|tools)[.=]/.test(arg),
    );
    const approvals = selected.map(
      (name) => `"${name}"={"approval_mode"="approve"}`,
    );
    expect(overrides).toEqual(
      selected.length
        ? [
            `mcp_servers.tableau.enabled_tools=${JSON.stringify(selected)}`,
            `mcp_servers.tableau.tools={${approvals.join(",")}}`,
          ]
        : [],
    );
  },
);

it("checks supplied and previous secrets in public names and nested settings before storage", async () => {
  const { service, secrets } = await fixture();
  const marker = 'fixture"quoted\\pat';
  const credentials = { patValue: marker };
  await expect(
    service.save({ ...tableau, name: marker, credentials }),
  ).rejects.toThrow(/credentials/i);
  await expect(
    service.save({
      ...tableau,
      settings: { ...tableau.settings, mcpArgs: ["prefix" + marker] },
      credentials,
    }),
  ).rejects.toThrow(/credentials/i);
  expect(secrets.values.size).toBe(0);
  const saved = await service.save({ ...tableau, credentials });
  await expect(
    service.save({ ...saved, name: marker, credentials: tableau.credentials }),
  ).rejects.toThrow(/credentials/i);
  expect(await service.credentials(saved.id)).toEqual(credentials);
});

it("allows loopback HTTP, rejects remote HTTP on save and on use of an old record", async () => {
  const { service, storage } = await fixture();
  const remote = { ...tableau.settings, server: "http://tableau.example" };
  await expect(service.save({ ...tableau, settings: remote })).rejects.toThrow(
    /HTTPS/,
  );
  const saved = await service.save({
    ...tableau,
    settings: { ...tableau.settings, server: "http://[::1]:8123" },
  });
  const file = await storage.read();
  file.records[0]!.settings = remote;
  await storage.write(file);
  await expect(service.snapshot(saved.id)).rejects.toThrow(/HTTPS/);
  await expect(
    service.materialize([{ ...binding(saved), settings: remote }], ["lookup"]),
  ).rejects.toThrow(/HTTPS/);
});

it("rejects invalid header input before storing or echoing it", async () => {
  const { service, secrets } = await fixture();
  const key = "fixture-first\nfixture-second";
  const save = service.save({ ...gateway, credentials: { apiKey: key } });
  await expect(save).rejects.toThrow(/credential/i);
  await expect(save).rejects.not.toThrow("fixture-first");
  expect(secrets.values.size).toBe(0);
});

it.each([
  "fixture-malformed",
  "{}",
  '{"apiKey":" "}',
  '{"patValue":"unrelated"}',
])(
  "allows repair of invalid stored credentials without echoing their value",
  async (value) => {
    const { service, secrets } = await fixture();
    const saved = await service.save(gateway);
    const [ref] = secrets.values.keys();
    secrets.values.set(ref!, value);
    const read = service.credentials(saved.id);
    await expect(read).rejects.toMatchObject({ code: "invalid" });
    await expect(read).rejects.not.toThrow(value);
    await service.save({ ...saved, credentials: { apiKey: "fixed-key" } });
    expect(await service.credentials(saved.id)).toEqual({
      apiKey: "fixed-key",
    });
    expect(secrets.values.size).toBe(1);
  },
);

it("keeps the current reference if credential storage denies access during a repair", async () => {
  const { service, secrets } = await fixture();
  const saved = await service.save(gateway);
  vi.spyOn(secrets, "read").mockRejectedValueOnce(
    new SecretStoreError("access_denied", "Unlock the store."),
  );
  await expect(
    service.save({ ...saved, credentials: { apiKey: "changed-key" } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  expect(await service.credentials(saved.id)).toEqual(gateway.credentials);
});

it("checks a selected Jev key when resolving, without reading credentials while listing", async () => {
  const { service, secrets } = await fixture();
  const saved = await service.save({
    name: "Jev",
    provider: "typesafe",
    settings: {},
    credentials: { apiKey: "fixture-key" },
  });
  const judge = new JevClassifier(service);
  await expect(judge.resolveConnection(saved.id)).resolves.toMatchObject({
    connectionId: saved.id,
  });
  secrets.values.clear();
  expect(await service.list()).toHaveLength(1);
  await expect(judge.resolveConnection(saved.id)).rejects.toMatchObject({
    code: "missing",
  });
  await judge.close();
});

it("advertises the Bedrock region rule used when saving", async () => {
  const { service } = await fixture();
  const schema = service
    .providers()
    .find((item) => item.id === "amazon-bedrock")!.settingsSchema as {
    required: string[];
    properties: { region: { pattern: string } };
  };
  expect(schema.required).toContain("region");
  for (const region of ["us-east-1", "bad-region"]) {
    const allowed = new RegExp(schema.properties.region.pattern).test(region);
    const validate = () => service.settings("amazon-bedrock", { region });
    if (allowed) expect(validate).not.toThrow();
    else expect(validate).toThrow();
  }
});

const cleanup: Array<() => Promise<void>> = [];
it("freezes provider authentication and materializes only its selected secret", async () => {
  const { service } = await fixture();
  const saved = await service.save({
    name: "Gateway",
    provider: "anthropic",
    settings: { authMode: "bearer", baseUrl: "https://gateway.example/v1" },
    credentials: { apiKey: "fixture-token" },
  });
  const binding = await service.freeze({
    connectionId: saved.id,
    provider: "anthropic",
    settings: {},
    credentialFields: [],
  });
  expect(binding.settings).toEqual({
    authMode: "bearer",
    baseUrl: "https://gateway.example/v1",
  });
  const material = await service.materialize([binding], []);
  expect(material.env).toEqual({
    ANTHROPIC_AUTH_TOKEN: "fixture-token",
    ANTHROPIC_BASE_URL: "https://gateway.example/v1",
  });
  expect(JSON.stringify(binding)).not.toContain("fixture-token");
});
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
it("stores credential references and returns public connection records only", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-secret-test-"));
  const secrets = new MemorySecrets();
  cleanup.push(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const service = new ConnectionService(directory, secrets);
  const secret = "test-secret-that-must-never-be-persisted-plain";
  const record = await service.save({
    name: "Test",
    provider: "tableau",
    settings: {
      server: "https://example.tableau.com",
      site: "example",
      patName: "test",
    },
    credentials: { patValue: secret },
  });
  expect(JSON.stringify(record)).not.toContain(secret);
  expect(
    await readFile(path.join(directory, "connections.json"), "utf8"),
  ).not.toContain(secret);
  expect((await service.credentials(record.id)).patValue).toBe(secret);
  const binding = await service.freeze({
    connectionId: record.id,
    provider: "tableau",
    settings: {},
    credentialFields: [],
  });
  expect(binding.settings.mcpArgs).toContain("@tableau/mcp-server@4.13.3");
  expect(binding.credentialFields).toEqual(["patValue"]);
  const typesafe = await service.save({
    name: "Jev",
    provider: "typesafe",
    settings: {},
    credentials: { apiKey: secret },
  });
  expect(JSON.stringify(typesafe)).not.toContain(secret);
  expect(
    await readFile(path.join(directory, "connections.json"), "utf8"),
  ).not.toContain(secret);
  expect(await service.credentials(typesafe.id)).toEqual({ apiKey: secret });
  expect(
    await service.freeze({
      connectionId: typesafe.id,
      provider: "typesafe",
      settings: {},
      credentialFields: [],
    }),
  ).toMatchObject({
    provider: "typesafe",
    settings: {},
    credentialFields: ["apiKey"],
  });
  await expect(
    service.save({
      name: "Unsafe Jev",
      provider: "typesafe",
      settings: { baseUrl: "https://elsewhere.example" },
      credentials: { apiKey: secret },
    }),
  ).rejects.toThrow();
  await expect(
    service.save({
      name: "Unsafe",
      provider: "tableau",
      settings: {
        server: "https://user:password@example.com",
        site: "",
        patName: "",
      },
    }),
  ).rejects.toThrow();
});

it("retains the current credential after an interrupted replacement and recovers staged items", async () => {
  const { directory, secrets, service, storage } = await fixture();
  const record = await service.save({
    name: "Test",
    provider: "openai",
    settings: {},
    credentials: { apiKey: "first" },
  });
  secrets.failWrite = true;
  await expect(
    service.save({ ...record, credentials: { apiKey: "replacement" } }),
  ).rejects.toThrow("Interrupted write");
  expect(await service.credentials(record.id)).toEqual({ apiKey: "first" });
  expect((await storage.read()).pendingDeletes).toHaveLength(1);
  secrets.failWrite = false;
  await migrateConnections(directory, secrets);
  expect(secrets.values.size).toBe(1);
  expect((await storage.read()).pendingDeletes).toEqual([]);
});

it.each(["snapshot", "redaction"])(
  "keeps a %s read valid across same-settings rotation",
  async (kind) => {
    const { secrets, service } = await fixture();
    const saved = await service.save(gateway);
    const read = secrets.read.bind(secrets);
    let rotate!: Promise<unknown>;
    vi.spyOn(secrets, "read").mockImplementationOnce(async (reference) => {
      rotate = service.save({
        ...saved,
        credentials: { apiKey: "rotated-key" },
      });
      // Give an uncoordinated writer time to retire the captured reference.
      await Promise.race([rotate, delay(100)]);
      return read(reference);
    });
    const values =
      kind === "snapshot"
        ? Object.values(await service.credentials(saved.id))
        : await service.redactionSecrets([saved.id]);
    expect(values).toEqual([gateway.credentials.apiKey]);
    await rotate;
    expect(await service.credentials(saved.id)).toEqual({
      apiKey: "rotated-key",
    });
    expect(secrets.values.size).toBe(1);
  },
);

it("rejects stale edits, deletes and probes after rotation but keeps frozen bindings usable", async () => {
  const { directory, service, secrets } = await fixture();
  const first = await service.save(gateway);
  const frozen = await service.freeze(binding(first));
  const expectedRevision = first.revision;
  expect(expectedRevision).toEqual(expect.any(String));
  expect(
    (await new ConnectionService(directory, secrets).list())[0]?.revision,
  ).toBe(expectedRevision);
  const rotation = service.save({
    ...first,
    expectedRevision,
    credentials: { apiKey: "rotated-key" },
  });
  const staleEdit = service.save({
    ...first,
    expectedRevision,
    name: "Old draft",
  });
  const staleDelete = service.delete(first.id, expectedRevision);
  const current = await rotation;
  expect(current.revision).not.toBe(expectedRevision);
  await expect(staleEdit).rejects.toThrow(/changed/i);
  await expect(staleDelete).rejects.toThrow(/changed/i);
  await expect(service.snapshot(first.id, first)).rejects.toThrow(/changed/i);
  expect(await service.list()).toEqual([current]);
  expect(frozen).not.toHaveProperty("revision");
  expect(
    (await service.materialize([frozen], [])).env.ANTHROPIC_AUTH_TOKEN,
  ).toBe("rotated-key");
  await service.delete(first.id, current.revision);
  expect(await service.list()).toEqual([]);
});

it("preserves an unfulfilled retirement across startup without hiding invalid storage", async () => {
  const { directory, secrets, service, storage } = await fixture();
  secrets.failWrite = true;
  secrets.failDelete = true;
  await expect(service.save(gateway)).rejects.toThrow("Interrupted write");
  expect((await migrateConnections(directory, secrets)).cleanupWarning).toMatch(
    /cleanup/i,
  );
  expect((await storage.read()).pendingDeletes).toHaveLength(1);
  expect(await service.list()).toEqual([]);
  secrets.failDelete = false;
  await migrateConnections(directory, secrets);
  expect((await storage.read()).pendingDeletes).toEqual([]);
  await writeFile(storage.filename, "{}");
  await expect(migrateConnections(directory, secrets)).rejects.toThrow(
    /storage/i,
  );
});

it("publishes replacement before retirement and retries failed cleanup after restart", async () => {
  const { directory, secrets, service, storage } = await fixture();
  const record = await service.save({
    name: "Test",
    provider: "openai",
    settings: {},
    credentials: { apiKey: "first" },
  });
  secrets.failDelete = true;
  await expect(
    service.save({ ...record, credentials: { apiKey: "replacement" } }),
  ).resolves.toMatchObject({
    id: record.id,
    cleanupWarning: expect.stringMatching(/cleanup/i),
  });
  expect(await service.credentials(record.id)).toEqual({
    apiKey: "replacement",
  });
  expect((await storage.read()).pendingDeletes).toHaveLength(1);
  secrets.failDelete = false;
  await migrateConnections(directory, secrets);
  expect(secrets.values.size).toBe(1);
  secrets.failDelete = true;
  await expect(service.delete(record.id)).resolves.toMatchObject({
    cleanupWarning: expect.stringMatching(/cleanup/i),
  });
  expect(await service.list()).toEqual([]);
  expect((await storage.read()).pendingDeletes).toHaveLength(1);
  secrets.failDelete = false;
  await migrateConnections(directory, secrets);
  expect(secrets.values.size).toBe(0);
});

it("copied workspaces expose metadata but cannot resolve or retire source credentials", async () => {
  const source = await fixture();
  const record = await source.service.save({
    name: "Test",
    provider: "openai",
    settings: {},
    credentials: { apiKey: "first" },
  });
  const destination = await fixture();
  await writeFile(
    destination.storage.filename,
    await readFile(source.storage.filename),
  );
  expect(await destination.service.list()).toMatchObject([
    { id: record.id, hasCredentials: false },
  ]);
  await expect(
    destination.service.save({
      ...record,
      settings: { baseUrl: "https://other.example" },
    }),
  ).rejects.toThrow(/credential/i);
  const local = await destination.service.save(gateway);
  expect(
    await destination.service.redactionSecrets([record.id, local.id]),
  ).toEqual([gateway.credentials.apiKey]);
  destination.secrets.values.clear();
  await expect(
    destination.service.redactionSecrets([local.id]),
  ).rejects.toMatchObject({ code: "missing" });
  await destination.service.delete(record.id);
  expect(source.secrets.values.size).toBe(1);
});

it("converts legacy records once and imports foreign metadata without ciphertext", async () => {
  const { directory, secrets, service, storage } = await fixture();
  const legacy = [
    {
      id: "legacy",
      name: "Test",
      provider: "openai",
      settings: {},
      credentialFields: ["apiKey"],
      hasCredentials: true,
      encryptedCredentials: "ciphertext",
    },
  ];
  await writeFile(storage.filename, JSON.stringify(legacy));
  await migrateConnections(directory, secrets, async () =>
    JSON.stringify({ apiKey: "first" }),
  );
  expect(await service.credentials("legacy")).toEqual({ apiKey: "first" });
  expect(await readFile(storage.filename, "utf8")).not.toContain("ciphertext");
  const copy = await fixture();
  await writeFile(copy.storage.filename, JSON.stringify(legacy));
  await migrateConnections(copy.directory, copy.secrets);
  expect(await copy.service.list()).toMatchObject([
    { id: "legacy", hasCredentials: false },
  ]);
});

it.skipIf(process.platform !== "win32")(
  "round-trips Windows DPAPI without a process supervisor",
  async () => {
    const { directory } = await fixture();
    const secrets = createWindowsSecretStore(directory);
    const reference = await secrets.allocate();
    const value = JSON.stringify({ apiKey: "fixture secret 🦊" });
    try {
      await secrets.write(reference, value);
      expect(await secrets.read(reference)).toBe(value);
      await expect(
        decryptWindowsCredential("invalid ciphertext"),
      ).rejects.toMatchObject({ code: "access_denied" });
    } finally {
      await secrets.delete(reference);
    }
  },
  30_000,
);
