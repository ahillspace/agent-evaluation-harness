import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isFileLoadingAllowed, normalizePath, resolveConfig } from "vite";
import { expect, it, vi } from "vitest";
import { createVitest } from "vitest/node";

const configFile = resolve("vite.config.ts");

it("discovers project tests without collecting saved or generated suites", async () => {
  const root = await mkdtemp(join(tmpdir(), "aeh-discovery-"));
  try {
    const project = ["src/a.test.ts", "src/web/b.spec.tsx", "tests/c.test.ts"];
    for (const name of [
      ...project,
      ".aeh/saved.test.ts",
      "coverage/d.spec.ts",
      "src/.aeh/e.test.ts",
    ]) {
      const file = join(root, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "");
    }
    const runner = await createVitest("test", {
      root,
      config: configFile,
      watch: false,
      maxWorkers: 1,
    });
    try {
      const suites = await runner.globTestSpecifications();
      expect(
        suites
          .map(({ moduleId }) => normalizePath(relative(root, moduleId)))
          .sort(),
      ).toEqual(project);
    } finally {
      await runner.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("keeps workspace files and Vite's sensitive files out of development static assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "aeh-web-"));
  try {
    vi.stubEnv("AEH_DATA_DIRECTORY", join(root, "my [saved] data"));
    const config = await resolveConfig({ root, configFile }, "serve");
    const allowed = (file: string) =>
      isFileLoadingAllowed(config, normalizePath(join(root, file)));
    for (const file of [
      ".aeh/workspace.sqlite",
      ".aeh/run/trace.json",
      "my [saved] data/workspace.sqlite",
      "my [saved] data/run/answer.json",
      ".git/config",
      ".env",
      ".env.local",
      "private.pem",
      "cert.crt",
    ])
      expect(allowed(file), file).toBe(false);
    expect(allowed("src/web/main.tsx")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
