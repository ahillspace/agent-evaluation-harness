import { afterEach, expect, it, vi } from "vitest";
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
import path from "node:path";
import { PosixProcessDriver } from "./posix.js";
import { WindowsProcessDriver } from "./windows.js";
vi.mock("node:fs/promises", { spy: true });
afterEach(() => vi.restoreAllMocks());

it.each([
  ["POSIX", PosixProcessDriver],
  ["Windows", WindowsProcessDriver],
] as const)(
  "publishes only complete, exclusive %s leases",
  async (_name, Driver) => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-initial-lease-"));
    const scopes = path.join(directory, "process-scopes");
    try {
      await mkdir(scopes);
      const driver = new Driver(directory);
      const id = randomUUID();
      const native =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      vi.mocked(writeFile).mockImplementationOnce(async (file) => {
        await native.writeFile(file, "");
        throw new Error("simulated interrupted write");
      });
      await expect(driver.prepare(id)).rejects.toThrow(/interrupted/);
      expect(await readdir(scopes)).toEqual([]);
      await driver.prepare(id);
      const lease = path.join(scopes, id + ".json");
      const initial = await readFile(lease, "utf8");
      expect(JSON.parse(initial)).toBeTruthy();
      await expect(driver.prepare(id)).rejects.toMatchObject({
        code: "EEXIST",
      });
      expect(await readFile(lease, "utf8")).toBe(initial);
      expect(await readdir(scopes)).toEqual([id + ".json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
