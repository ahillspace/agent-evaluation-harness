import { afterEach, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  chmod,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  resolveCommand,
  resolveExecutable,
  inheritedEnvironment,
} from "./commands.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
it("preserves explicit executable paths and literal Unicode arguments", () => {
  const args = ["space in argument", "caf\u00e9", "$(not-a-shell-command)"];
  expect(resolveCommand(process.execPath, args)).toEqual({
    executable: process.execPath,
    args,
  });
});
it("does not inherit unrelated host credentials", () => {
  expect(inheritedEnvironment()).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
  expect(inheritedEnvironment()).not.toHaveProperty("OPENAI_API_KEY");
});
it("resolves the OpenCode V2 native executable behind a Windows npm launcher", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-opencode-npm-"));
  directories.push(directory);
  const binary = path.join(
    directory,
    "node_modules/@opencode/cli/bin/opencode.exe",
  );
  await mkdir(path.dirname(binary), { recursive: true });
  await writeFile(binary, "fixture", { mode: 0o700 });
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveExecutable("opencode", { PATH: directory })).toBe(binary);
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
});
it.skipIf(process.platform === "win32")(
  "resolves executable symlinks and rejects directories and files without execute permission",
  async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "aeh commands \u00e9-"),
    );
    directories.push(directory);
    const file = path.join(directory, "provider");
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    expect(() => resolveExecutable("provider", { PATH: directory })).toThrow(
      "unavailable",
    );
    await chmod(file, 0o700);
    expect(resolveExecutable("provider", { PATH: directory })).toBe(file);
    await symlink(file, path.join(directory, "alias"));
    expect(resolveExecutable("alias", { PATH: directory })).toBe(
      path.join(directory, "alias"),
    );
    await mkdir(path.join(directory, "folder"));
    expect(() => resolveExecutable("folder", { PATH: directory })).toThrow(
      "unavailable",
    );
  },
);

it("resolves explicit relative commands from the engine directory and never searches PATH for paths", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-explicit-"));
  directories.push(directory);
  const name = path.join("missing", "provider.exe");
  const shadow = path.join(directory, name);
  await mkdir(path.dirname(shadow));
  await writeFile(shadow, "fixture", { mode: 0o700 });
  const env = { PATH: directory };
  expect(() => resolveExecutable(name, env)).toThrow(/unavailable/);
  const relative = path.relative(process.cwd(), shadow);
  expect(resolveExecutable(relative, env)).toBe(shadow);
  if (process.platform !== "win32") {
    const absolute = "/missing/provider.exe";
    expect(() => resolveCommand(absolute, [], env)).toThrow(/unavailable/);
  }
});

it.skipIf(process.platform !== "win32")(
  "never substitutes a PATH executable for a missing Windows drive-relative command",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-drive-"));
    directories.push(directory);
    const name = `${randomUUID()}.exe`;
    const shadow = path.join(directory, name);
    await writeFile(shadow, "fixture");
    const env = { PATH: directory };
    const drive = path.parse(directory).root.slice(0, 2);
    expect(resolveExecutable(name, env)).toBe(shadow);
    expect(() => resolveExecutable(drive + name, env)).toThrow(/unavailable/);
  },
);
