import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createApplication } from "../../src/application/application.js";
import type { SecretStore } from "../../src/runtime/secrets/store.js";
import { TargetRegistry } from "../../src/runtime/targets/registry.js";
import { ExternalTargetCatalog } from "../../src/runtime/targets/catalog.js";
import { HttpTargetAdapter } from "../../src/runtime/targets/http-adapter.js";
import { fixtureAgent, fixtureRuntime } from "../fixtures/application.js";
import { targetFixture } from "../fixtures/runtime-targets.js";

async function workspace(endpoint = "https://fixture.invalid/") {
  const dataDirectory = await mkdtemp(join(tmpdir(), "aeh-retention-"));
  onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  const values = new Map<string, string>();
  const secrets: SecretStore = {
    allocate: async () => randomUUID(),
    owns: async (key) => values.has(key),
    read: async (key) => values.get(key)!,
    write: async (key, value) => {
      values.set(key, value);
    },
    delete: async (key) => {
      values.delete(key);
    },
  };
  const open = async () => {
    const adapter = new HttpTargetAdapter(
      async (target) => target,
      async () => undefined,
    );
    const catalog = new ExternalTargetCatalog(
      dataDirectory,
      secrets,
      adapter.validate.bind(adapter),
      adapter.credentials.bind(adapter),
    );
    const runtime = fixtureRuntime({
      externalTargets: catalog,
      async recover() {
        await catalog.recover();
        return { errors: [], recovered: [] };
      },
      async resolveTarget(target) {
        return targetFixture.resolveTarget.call(
          this,
          target.kind === "external" ? await catalog.resolve(target) : target,
        );
      },
    });
    const app = await createApplication({ dataDirectory, runtime });
    onTestFinished(() => app.close());
    return { app, catalog, runtime };
  };
  const current = await open();
  const bank = await current.app.execute("banks.create", {
    name: "Bank",
    questions: [{ id: "q", text: "Value?", expected: 42 }],
  });
  const saved = await current.app.execute("targets.save", {
    name: "Endpoint",
    target: {
      kind: "external",
      name: "Endpoint",
      adapterId: "http",
      adapterVersion: 1,
      configuration: {
        endpoint,
        authentication: { kind: "bearer", credentialReference: "unbound" },
      },
    },
    credential: randomUUID(),
  });
  const input = { bankRevisionId: bank.id, idempotencyKey: "shared" };
  return { ...current, dataDirectory, values, open, saved, input, secrets };
}

async function credentialRun(waitMs: number, fails: boolean) {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    if (requests === 1)
      secrets.read = async (reference) => {
        await delay(waitMs);
        if (fails) throw new Error("Store unavailable");
        return read(reference);
      };
    response.end('{"answer":42}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const { app, saved, runtime, catalog, input, secrets } = await workspace(
    "http://127.0.0.1:" + address.port,
  );
  const read = secrets.read;
  const registry = new TargetRegistry(
    [
      new HttpTargetAdapter(
        (t) => catalog.resolve(t),
        (t) => catalog.credential(t),
      ),
    ],
    1,
  );
  onTestFinished(() => registry.close());
  runtime.execute = registry.invoke.bind(registry);
  const { run } = await app.execute("runs.launch", {
    ...input,
    target: saved.target,
    repetitions: fails ? 4 : 2,
    limits: { timeoutMs: 1000 },
  });
  await app.waitForIdle();
  secrets.read = read;
  return { app, runId: run.id, requests: () => requests };
}
it("keeps the request deadline for a successful but late credential read", async () => {
  const { app, runId, requests } = await credentialRun(1230, false);
  const view = await app.execute("runs.get", { runId });
  expect(requests()).toBe(1);
  expect(view.run.status).toBe("completed");
  expect(view.attempts[1]).toMatchObject({
    status: "failed",
    remoteCompletion: "not-dispatched",
    failure: { code: "timeout" },
  });
});
it.each([0, 1230])(
  "resumes unsent questions after a credential outage reported in %i ms",
  async (waitMs) => {
    const { app, runId, requests } = await credentialRun(waitMs, true);
    const halted = await app.execute("runs.get", { runId });
    expect(requests()).toBe(1);
    expect(halted.run.status).toBe("halted");
    expect(halted.attempts[1]).toMatchObject({
      status: "interrupted",
      remoteCompletion: "not-dispatched",
      failure: {
        code: "credentials_unavailable",
        classification: {
          category: "authentication",
          retrySafety: "not-started",
        },
      },
    });
    await app.execute("runs.control", { runId, action: "resume" });
    await app.waitForIdle();
    const finished = await app.execute("runs.get", { runId });
    expect(finished.run.status).toBe("completed");
    expect(finished.progress.completed).toBe(4);
    expect(finished.attempts).toHaveLength(5);
    expect(requests()).toBe(4);
  },
);

it("releases an unused credential when a competing managed launch wins the same key", async () => {
  const { app, runtime, values, open, saved, input } = await workspace();
  const resolve = runtime.resolveTarget.bind(runtime);
  runtime.resolveTarget = async (target) => {
    const result = await resolve(target);
    if (target.kind === "external")
      await app.execute("runs.launch", { ...input, agent: fixtureAgent });
    return result;
  };
  await expect(
    app.execute("runs.launch", { ...input, target: saved.target }),
  ).rejects.toMatchObject({ code: "idempotency_conflict" });
  await app.waitForIdle();
  await app.execute("targets.delete", { targetId: saved.id });
  await app.close();
  const restarted = await open();
  expect((await restarted.app.execute("workspace.get", {})).totalRuns).toBe(1);
  expect(values.size).toBe(0);
});

it("rejects publication when deletion wins after initial target resolution", async () => {
  const { app, runtime, saved, input } = await workspace();
  const resolve = runtime.resolveTarget.bind(runtime);
  runtime.resolveTarget = async (target) => {
    const result = await resolve(target);
    await app.execute("targets.delete", { targetId: saved.id });
    return result;
  };
  await expect(
    app.execute("runs.launch", { ...input, target: saved.target }),
  ).rejects.toThrow(/credential/i);
  expect((await app.execute("workspace.get", {})).totalRuns).toBe(0);
});

it("protects a published credential across a restart during endpoint deletion", async () => {
  const { app, dataDirectory, values, open, saved, input } = await workspace();
  const { run } = await app.execute("runs.launch", {
    ...input,
    target: saved.target,
  });
  await app.waitForIdle();
  await app.close();
  // Simulate interruption after the catalog save but before pending cleanup.
  const file = join(dataDirectory, "external-targets.json");
  const catalog = JSON.parse(await readFile(file, "utf8"));
  await writeFile(
    file,
    JSON.stringify({
      ...catalog,
      records: [],
      pendingDeletes: [...values.keys()],
    }),
  );
  const restarted = await open();
  expect(await restarted.catalog.resolve(saved.target)).toEqual(saved.target);
  const replay = await restarted.app.execute("runs.launch", {
    ...input,
    target: saved.target,
  });
  expect(replay.run.id).toBe(run.id);
});

it("protects a replacement credential from stale edits and deletes", async () => {
  const { app, saved, values } = await workspace();
  const { id, name, target, revision: expectedRevision } = saved;
  const current = await app.execute("targets.save", {
    id,
    name,
    target,
    credential: randomUUID(),
  });
  const oldEdit = {
    id,
    expectedRevision,
    name: "Old",
    target: {
      ...target,
      configuration: { endpoint: "https://fixture.invalid/" },
    },
  };
  await expect(app.execute("targets.save", oldEdit)).rejects.toMatchObject({
    code: "invalid_state",
  });
  await expect(
    app.execute("targets.delete", { targetId: id, expectedRevision }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  expect(await app.execute("targets.list", {})).toEqual([current]);
  expect(values.size).toBe(1);
  await app.execute("targets.delete", {
    targetId: id,
    expectedRevision: current.revision,
  });
  expect(values.size).toBe(0);
});

it.each(["save", "delete"])(
  "reports a committed %s while retiring the prior credential on recovery",
  async (operation) => {
    const { app, saved, values, secrets, open } = await workspace();
    const remove = secrets.delete;
    secrets.delete = async () => {
      throw new Error("Mock store unavailable");
    };
    const { id, name, target } = saved;
    const result =
      operation === "delete"
        ? await app.execute("targets.delete", { targetId: id })
        : await app.execute("targets.save", {
            id,
            name,
            target,
            credential: randomUUID(),
          });
    expect(result.cleanupWarning).toMatch(/cleanup/i);
    const listed = await app.execute("targets.list", {});
    expect(listed.map((entry) => entry.target)).toEqual(
      "target" in result ? [result.target] : [],
    );
    expect(values.size).toBe(listed.length + 1);
    await app.close();
    const restarted = await open();
    const workspaceView = await restarted.app.execute("workspace.get", {});
    expect(workspaceView.banks).toHaveLength(1);
    expect(workspaceView.connectionCleanupWarning).toMatch(/external agent/i);
    expect(await restarted.app.execute("targets.list", {})).toEqual(listed);
    expect(values.size).toBe(listed.length + 1);
    await restarted.app.close();
    secrets.delete = remove;
    const recovered = await open();
    expect(
      (await recovered.app.execute("workspace.get", {}))
        .connectionCleanupWarning,
    ).toBeUndefined();
    expect(values.size).toBe(listed.length);
  },
);

it("does not retain credentials when a sample cannot publish its snapshot", async () => {
  const { app, dataDirectory, values, saved, open } = await workspace();
  await mkdir(join(dataDirectory, "artifacts"), { recursive: true });
  await writeFile(join(dataDirectory, "artifacts", "samples"), "blocked");
  await expect(
    app.execute("targets.sample", {
      target: saved.target,
      question: { id: "q", text: "Sample" },
    }),
  ).rejects.toMatchObject({ code: expect.any(String) });
  await app.execute("targets.delete", { targetId: saved.id });
  await app.close();
  await open();
  expect(values.size).toBe(0);
});

it("publishes simultaneous sample snapshots before retiring their shared entry", async () => {
  const { app, dataDirectory, values, saved, open } = await workspace();
  const input = { target: saved.target, question: { id: "q", text: "Sample" } };
  await Promise.all([
    app.execute("targets.sample", input),
    app.execute("targets.sample", input),
  ]);
  const directory = join(dataDirectory, "artifacts", "samples");
  const ids = await readdir(directory);
  expect(ids).toHaveLength(2);
  for (const id of ids)
    expect(
      JSON.parse(await readFile(join(directory, id, "sample.json"), "utf8"))
        .target,
    ).toEqual(saved.target);
  await app.execute("targets.delete", { targetId: saved.id });
  await app.close();
  const { catalog } = await open();
  expect(values.size).toBe(1);
  expect(await catalog.resolve(saved.target)).toEqual(saved.target);
});

it.each([true, false])(
  "recovers a sample interrupted during publication (snapshot exists: %s)",
  async (published) => {
    const { app, dataDirectory, values, saved, open } = await workspace();
    await app.close();
    const filename = join(dataDirectory, "external-targets.json");
    const file = JSON.parse(await readFile(filename, "utf8"));
    const attemptId = "sample_" + randomUUID();
    const directory = join(dataDirectory, "artifacts", "samples", attemptId);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, published ? "sample.json" : "sample.tmp"),
      JSON.stringify({ target: saved.target }),
    );
    file.pendingSample = { attemptId, reference: [...values.keys()][0] };
    await writeFile(filename, JSON.stringify(file));
    const restarted = await open();
    await restarted.app.execute("targets.delete", { targetId: saved.id });
    expect(values.size).toBe(published ? 1 : 0);
  },
);

it("bounds the mapped UTF-8 preview before sending a sample", () => {
  const adapter = new HttpTargetAdapter(
    async (target) => target,
    async () => undefined,
  );
  const preview = (n: number) =>
    adapter.preview(
      {
        kind: "external",
        name: "Preview",
        adapterId: "http",
        adapterVersion: 1,
        configuration: {
          endpoint: "https://fixture.invalid/",
          body: Array.from({ length: n }, () => null),
          bindings: Array.from({ length: n }, (_, i) => ({
            pointer: "/" + i,
            source: "question",
          })),
        },
      },
      { id: "q", text: "é".repeat(100000), tags: [] },
    );
  expect(preview(5)).toHaveLength(5);
  expect(() => preview(6)).toThrow(/byte limit/);
});
