import { createHash } from "node:crypto";
import { cp, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createApplication } from "../application/application.js";
import {
  fixtureAgent,
  fixtureRuntime,
} from "../../tests/fixtures/application.js";
import { canonical, digest } from "../domain/identity.js";
import { Database } from "./database.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function scratch() {
  const path = await mkdtemp(join(tmpdir(), "aeh-workspace-"));
  directories.push(path);
  return path;
}
const open = (dataDirectory: string) =>
  createApplication({ dataDirectory, runtime: fixtureRuntime() });

it("orders object keys deterministically even when different keys collate equally", () => {
  const values = { ä: 1, "a\u0308": 2, z: 3 };
  expect(canonical(values)).toBe(
    canonical(Object.fromEntries(Object.entries(values).reverse())),
  );
  expect(canonical(values)).toBe('{"a\u0308":2,"z":3,"ä":1}');
});

it("verifies the exact original output order on legacy evidence without trusting altered output", async () => {
  const path = join(await scratch(), "workspace.sqlite");
  new Database(path).close();
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA user_version=5");
  const original = '{"answer":{"ä":2,"10":10,"2":2},"text":"ok"}';
  const evidenceHash = createHash("sha256").update(original).digest("hex");
  raw
    .prepare("INSERT INTO records(kind,id,value) VALUES('attempt','old',?)")
    .run(
      `{"id":"old","runId":"run","resultId":"r","status":"completed","evidenceHash":"${evidenceHash}","output":${original}}`,
    );
  raw.close();
  const db = new Database(path);
  try {
    const saved = db.require("attempt", "old");
    expect(db.verifyAttemptEvidence(saved)).toBe(true);
    expect(
      db.verifyAttemptEvidence({ ...saved, output: { text: "ok", answer: 0 } }),
    ).toBe(false);
    expect(db.verifyAttemptEvidence({ ...saved, evidenceHash: "wrong" })).toBe(
      false,
    );
  } finally {
    db.close();
  }
});

it("honors legacy locale-based replay hashes while still rejecting a changed request", async () => {
  const path = join(await scratch(), "workspace.sqlite");
  new Database(path).close();
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA user_version=5");
  raw
    .prepare("INSERT INTO records(kind,id,value) VALUES('run','old',?)")
    .run('{"id":"old"}');
  raw
    .prepare("INSERT INTO idempotency VALUES('key',?,'run','old')")
    .run(createHash("sha256").update('{"ä":2,"z":1}').digest("hex"));
  raw.close();
  const db = new Database(path);
  try {
    const input = { z: 1, ä: 2 };
    expect(db.idempotent("key", digest(input), input)).toEqual({
      kind: "run",
      id: "old",
    });
    const changed = { ...input, z: 3 };
    expect(() => db.idempotent("key", digest(changed), changed)).toThrow(
      /different input/,
    );
  } finally {
    db.close();
  }
});

it("isolates setup drafts between copies while preserving same-location identity", async () => {
  const root = await scratch(),
    a = join(root, "A"),
    b = join(root, "B");
  const key = async (path: string) => {
    const app = await open(path);
    try {
      return (await app.execute("workspace.get", {})).workspaceId;
    } finally {
      await app.close();
    }
  };
  const original = await key(a);
  await cp(a, b, { recursive: true });
  expect(await key(b)).not.toBe(original);
  expect(await key(a)).toBe(original);
  if (process.platform !== "win32") {
    const alias = join(root, "same-workspace");
    await symlink(a, alias);
    expect(await key(alias)).toBe(original);
  }
  expect(original).not.toContain(root);
});

it.skipIf(process.platform === "win32")(
  "creates private catalogs, side files and answer artifacts without changing the parent",
  async () => {
    const root = await scratch(),
      dir = join(root, "workspace");
    const before = (await stat(root)).mode;
    const app = await open(dir);
    try {
      const bank = await app.execute("banks.create", {
        name: "Bank",
        questions: [{ id: "q", text: "Question", expected: 42 }],
      });
      const { run } = await app.execute("runs.launch", {
        agent: fixtureAgent,
        bankRevisionId: bank.id,
      });
      await app.waitForIdle();
      const { attempts } = await app.execute("runs.get", { runId: run.id });
      const artifacts = join(dir, "artifacts", run.id, attempts[0]!.id);
      for (const path of [
        dir,
        ...["", "-wal", "-shm"].map((suffix) =>
          join(dir, "workspace.sqlite" + suffix),
        ),
        artifacts,
        join(artifacts, "answer.json"),
      ]) {
        expect((await stat(path)).mode & 0o077, path).toBe(0);
      }
      expect((await stat(root)).mode).toBe(before);
    } finally {
      await app.close();
    }
  },
);
