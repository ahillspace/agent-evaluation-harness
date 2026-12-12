import { expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProcessSupervisor } from "../process-supervisor.js";
import { WindowsProcessDriver } from "./windows.js";

it.skipIf(process.platform !== "win32")(
  "closes inherited pipes and recovers the job on cancellation during Windows startup",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "aeh-startup-job-"));
    const driver = new WindowsProcessDriver(directory);
    const supervisor = new ProcessSupervisor({ driver });
    try {
      await supervisor.recover();
      const launch = driver.launch.bind(driver);
      for (const delay of [0, 10, 50]) {
        const controller = new AbortController();
        driver.launch = async (input) => {
          const scope = await launch(input);
          setTimeout(() => controller.abort(), delay);
          return scope;
        };
        const result = await supervisor.run({
          cwd: directory,
          executable: process.execPath,
          args: ["-e", "setInterval(()=>{},1000)"],
          signal: controller.signal,
        });
        expect(result.interrupted).toBe(true);
        expect(supervisor.activeReservations).toBe(0);
        expect(
          (await readdir(path.join(directory, "process-scopes"))).filter(
            (name) => name.endsWith(".json"),
          ),
        ).toEqual([]);
      }
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  45000,
);
