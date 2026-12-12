import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it, onTestFinished, vi } from "vitest";
import * as application from "../src/application/application.js";
import { startServer } from "../src/server.js";

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "aeh-tools-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("excludes workspace bytes in both formatting modes while checking adjacent files", async () => {
  const root = await scratch();
  for (const file of [
    "package.json",
    ".gitignore",
    ".prettierignore",
    "scripts/format.mjs",
  ])
    await cp(file, join(root, file));
  await mkdir(join(root, "empty"));
  await symlink(
    resolve("node_modules"),
    join(root, "node_modules"),
    "junction",
  );
  const workspace = join(root, "my [saved] data");
  const saved = '{"answer":42}';
  for (const dir of [workspace, join(root, ".aeh"), join(root, "my s data")]) {
    await mkdir(dir);
    await writeFile(join(dir, "answer.json"), saved);
  }
  const format = (command: string) =>
    promisify(execFile)("npm", ["run", command], {
      cwd: root,
      shell: process.platform === "win32",
      env: {
        ...process.env,
        npm_config_offline: "true",
        AEH_DATA_DIRECTORY: workspace,
      },
    });
  await format("format");
  expect(await readFile(join(root, "my s data", "answer.json"), "utf8")).toBe(
    '{ "answer": 42 }\n',
  );
  expect(await readFile(join(root, ".aeh", "answer.json"), "utf8")).toBe(saved);
  expect(await readFile(join(workspace, "answer.json"), "utf8")).toBe(saved);
  await format("format:check");
  const earlier = join(root, "archive", "previous [saved]");
  const artifact = join(earlier, "artifacts", "attempt", "answer.json");
  await mkdir(join(earlier, "artifacts", "attempt"), { recursive: true });
  await writeFile(join(earlier, "workspace.sqlite"), "synthetic");
  await writeFile(artifact, saved);
  await format("format:check");
  await writeFile(join(root, "archive", "notes.json"), saved);
  await format("format");
  expect(await readFile(artifact, "utf8")).toBe(saved);
  expect(await readFile(join(root, "archive", "notes.json"), "utf8")).toBe(
    '{ "answer": 42 }\n',
  );
}, 30_000);

it("rejects a workspace inside the web output before opening it", async () => {
  const open = vi
    .spyOn(application, "createApplication")
    .mockRejectedValue(new Error("Opened workspace"));
  try {
    for (const dataDirectory of ["web-dist", "web-dist/sub/new"]) {
      await expect(startServer({ dataDirectory, port: 0 })).rejects.toThrow(
        /outside.*web-dist/,
      );
    }
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it("keeps an old workspace when the build environment changes and still cleans stale assets", async () => {
  const root = await scratch();
  const output = join(root, "web-dist");
  const workspace = join(output, "old", "data");
  const catalog = join(workspace, "workspace.sqlite");
  await mkdir(workspace, { recursive: true });
  await writeFile(catalog, "saved");
  await writeFile(
    join(root, "index.html"),
    "<!doctype html><title>Test</title>",
  );
  const rebuild = () =>
    build({ root, configFile: resolve("vite.config.ts"), logLevel: "silent" });
  await expect(rebuild()).rejects.toThrow(/workspace.*outside/i);
  expect(await readFile(catalog, "utf8")).toBe("saved");
  await rm(workspace, { recursive: true });
  await rebuild();
  await expect(readFile(join(output, "old"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(join(output, "index.html"), "utf8")).toContain(
    "<title>Test</title>",
  );
}, 15_000);
