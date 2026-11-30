import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LinuxSecretStore } from "./linux.js";
import { WorkspaceSecretScope } from "./scope.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-linux-secrets-"));
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  const scope = new WorkspaceSecretScope(
    workspace,
    path.join(directory, "local"),
  );
  return { directory, scope };
}
const success = { code: 0, stdout: "", stderr: "" };
const missing = { code: 1, stdout: "", stderr: "" };

it("stores encoded secrets through stdin, verifies them, and preserves Unicode and whitespace", async () => {
  const { scope } = await fixture();
  const secret = '\n"; shell text $HOME 🦊\n  ';
  const encoded = Buffer.from(secret).toString("base64");
  const command = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockResolvedValue({
      ...success,
      stdout: encoded,
    });
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  await store.write(reference, secret);
  expect(await store.read(reference)).toBe(secret);
  expect(command.mock.calls[0]?.[0]).toEqual({
    executable: "/usr/bin/secret-tool",
    args: [
      "store",
      "--label=Agent Evaluation Harness credential",
      "service",
      "com.agent-evaluation-harness.credentials.v1",
      "account",
      reference,
    ],
    input: encoded,
  });
  expect(command.mock.calls[1]?.[0]).toEqual({
    executable: "/usr/bin/secret-tool",
    args: [
      "lookup",
      "service",
      "com.agent-evaluation-harness.credentials.v1",
      "account",
      reference,
    ],
  });
  expect(
    JSON.stringify(command.mock.calls.map(([call]) => call.args)),
  ).not.toContain(encoded);
  expect(
    JSON.stringify(command.mock.calls.map(([call]) => call.args)),
  ).not.toContain(secret);
});

it("refuses foreign workspace references before invoking Secret Service", async () => {
  const { directory, scope } = await fixture();
  const copy = path.join(directory, "copy");
  await mkdir(copy);
  const other = new WorkspaceSecretScope(copy, path.join(directory, "local"));
  const reference = await other.allocate();
  const command = vi.fn();
  const store = new LinuxSecretStore(scope, command);
  expect(await store.owns(reference)).toBe(false);
  await expect(store.read(reference)).rejects.toMatchObject({
    code: "foreign_workspace",
  });
  await expect(store.write(reference, "secret")).rejects.toMatchObject({
    code: "foreign_workspace",
  });
  await expect(store.delete(reference)).rejects.toMatchObject({
    code: "foreign_workspace",
  });
  expect(command).not.toHaveBeenCalled();
});

it("rejects empty and oversized values without starting a password request", async () => {
  const { scope } = await fixture();
  const command = vi.fn();
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  for (const value of ["", "x".repeat(32 * 1024 + 1), "🦊".repeat(8193)])
    await expect(store.write(reference, value)).rejects.toMatchObject({
      code: "invalid",
    });
  expect(command).not.toHaveBeenCalled();
});

it("accepts a bounded credential at the size limit", async () => {
  const { scope } = await fixture();
  const secret = "x".repeat(32 * 1024);
  const command = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockResolvedValue({
      ...success,
      stdout: Buffer.from(secret).toString("base64"),
    });
  const store = new LinuxSecretStore(scope, command);
  await expect(
    store.write(await store.allocate(), secret),
  ).resolves.toBeUndefined();
});

it("reports missing credentials and permits idempotent deletion", async () => {
  const { scope } = await fixture();
  const command = vi
    .fn()
    .mockImplementation(async ({ args }: { args: string[] }) =>
      args[0] === "search" ? success : missing,
    );
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  await expect(store.read(reference)).rejects.toMatchObject({
    code: "missing",
  });
  await expect(store.delete(reference)).resolves.toBeUndefined();
  expect(command.mock.calls.some(([call]) => call.args[0] === "clear")).toBe(
    true,
  );
  command.mockResolvedValue(success);
  await expect(store.delete(reference)).resolves.toBeUndefined();
});

it("distinguishes a locked credential from a missing credential", async () => {
  const { scope } = await fixture();
  const command = vi
    .fn()
    .mockResolvedValueOnce(missing)
    .mockResolvedValue({
      ...success,
      stdout: "[/locked/item]\nsecret = <locked>\n",
    });
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  await expect(store.read(reference)).rejects.toMatchObject({
    code: "access_denied",
  });
  expect(command.mock.calls[1]?.[0].args).toEqual([
    "search",
    "--all",
    "service",
    "com.agent-evaluation-harness.credentials.v1",
    "account",
    reference,
  ]);
});

it.each([0, 1])(
  "does not report successful deletion when a locked item remains (clear status %s)",
  async (code) => {
    const { scope } = await fixture();
    const command = vi
      .fn()
      .mockResolvedValueOnce({ ...success, code })
      .mockResolvedValue({
        ...success,
        stdout: "[/locked/item]\nsecret = <locked>\n",
      });
    const store = new LinuxSecretStore(scope, command);
    await expect(store.delete(await store.allocate())).rejects.toMatchObject({
      code: "access_denied",
    });
  },
);

it("does not claim absence when the scoped verification search fails", async () => {
  const { scope } = await fixture();
  const command = vi.fn().mockResolvedValueOnce(missing).mockResolvedValue({
    code: 1,
    stdout: "",
    stderr: "Secret Service unavailable: private diagnostic",
  });
  const store = new LinuxSecretStore(scope, command);
  await expect(store.read(await store.allocate())).rejects.toMatchObject({
    code: "unavailable",
  });
});

it.each([
  [
    "org.freedesktop.Secret.Error.IsLocked: private diagnostic",
    "access_denied",
  ],
  [
    "org.freedesktop.DBus.Error.AccessDenied: private diagnostic",
    "access_denied",
  ],
  ["The operation was cancelled: private diagnostic", "access_denied"],
  ["Cannot autolaunch D-Bus: private diagnostic", "unavailable"],
])("sanitizes native failures for %s", async (stderr, code) => {
  const { scope } = await fixture();
  const command = vi.fn().mockResolvedValue({ code: 1, stdout: "", stderr });
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  for (const action of [
    () => store.read(reference),
    () => store.write(reference, "secret"),
    () => store.delete(reference),
  ]) {
    await expect(action()).rejects.toMatchObject({ code });
    await expect(action()).rejects.not.toThrow("private diagnostic");
  }
});

it("does not interpret unexplained native errors as missing credentials", async () => {
  const { scope } = await fixture();
  const command = vi
    .fn()
    .mockResolvedValue({ code: 2, stdout: "", stderr: "" });
  const store = new LinuxSecretStore(scope, command);
  const reference = await store.allocate();
  await expect(store.read(reference)).rejects.toMatchObject({
    code: "unavailable",
  });
  await expect(store.delete(reference)).rejects.toMatchObject({
    code: "unavailable",
  });
  command.mockResolvedValue(missing);
  await expect(store.write(reference, "secret")).rejects.toMatchObject({
    code: "unavailable",
  });
});

it.each([
  "",
  "not base64",
  "eA==\nextra",
  "//==",
  Buffer.from("x".repeat(32 * 1024 + 1)).toString("base64"),
])(
  "rejects invalid stored credential data without exposing it",
  async (stdout) => {
    const { scope } = await fixture();
    const command = vi.fn().mockResolvedValue({ ...success, stdout });
    const store = new LinuxSecretStore(scope, command);
    await expect(store.read(await store.allocate())).rejects.toMatchObject({
      code: "invalid",
    });
  },
);

it("does not report a write as successful when its stored value differs", async () => {
  const { scope } = await fixture();
  const command = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockResolvedValue({
      ...success,
      stdout: Buffer.from("different").toString("base64"),
    });
  const store = new LinuxSecretStore(scope, command);
  await expect(
    store.write(await store.allocate(), "secret"),
  ).rejects.toMatchObject({ code: "unavailable" });
});

it.skipIf(
  process.platform !== "linux" || process.env.AEH_TEST_LINUX_KEYRING !== "1",
)(
  "round-trips the desktop Secret Service and removes its fixture",
  async () => {
    const { scope } = await fixture();
    const store = new LinuxSecretStore(scope);
    const reference = await store.allocate();
    try {
      const value = 'fixture credential 🦊\nwith "quotes" and spaces  ';
      await store.write(reference, value);
      expect(await store.read(reference)).toBe(value);
      await store.delete(reference);
      await expect(store.read(reference)).rejects.toMatchObject({
        code: "missing",
      });
    } finally {
      await store.delete(reference);
    }
  },
  30_000,
);
