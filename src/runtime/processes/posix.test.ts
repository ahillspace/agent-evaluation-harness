import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProcessSupervisor } from "../process-supervisor.js";
import { inheritedEnvironment } from "../commands.js";
import { monotonicMs } from "./contracts.js";
import { PosixProcessDriver } from "./posix.js";
import { readLease, processIdentity, verifyOwner } from "./posix-state.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-posix-"));
  const driver = new PosixProcessDriver(directory);
  const supervisor = new ProcessSupervisor({
    driver,
    maxConcurrentInvocations: 2,
  });
  cleanup.push(async () => {
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  });
  await supervisor.recover();
  return { directory, supervisor, driver };
}
describe.skipIf(process.platform === "win32")(
  "managed POSIX process scopes",
  () => {
    it.skipIf(process.platform !== "linux")(
      "verifies helpers installed under Unicode paths",
      async () => {
        const entry = "/tmp/Unité test/runner.js";
        const id = randomUUID();
        const child = spawn(process.execPath, [
          "-e",
          "setTimeout(()=>{},10000)",
          entry,
          id,
        ]);
        const exited = once(child, "exit");
        try {
          await once(child, "spawn");
          const pid = child.pid!;
          const started = (await processIdentity(pid))!.started;
          await expect(verifyOwner(pid, started, id, entry)).resolves.toBe(
            true,
          );
          await expect(
            verifyOwner(pid, started, id, entry.replace("é", "??")),
          ).rejects.toThrow(/identity/);
        } finally {
          child.kill();
          await exited;
        }
      },
    );
    it.each([350000, 500000])(
      "drains output under backpressure with a %i byte limit",
      async (maxOutputBytes) => {
        const { directory, supervisor } = await setup();
        const result = await supervisor.run({
          executable: process.execPath,
          args: [
            "-e",
            'process.stdout.write("ready\\n" + "x".repeat(400000) + "\\nusage\\n"); process.stderr.write("diagnostic")',
          ],
          cwd: directory,
          timeoutMs: 10000,
          maxOutputBytes,
          onLine(line) {
            // Simulate the engine persisting a preceding event across group shutdown.
            if (line === "ready")
              Atomics.wait(
                new Int32Array(new SharedArrayBuffer(4)),
                0,
                0,
                1200,
              );
          },
        });
        expect(result.outputLimited).toBe(maxOutputBytes === 350000);
        expect(result.stdout.length + result.stderr.length).toBe(
          Math.min(maxOutputBytes, 400023),
        );
        if (!result.outputLimited) {
          expect(result.exitCode).toBe(0);
          expect(result.stdout.endsWith("\nusage\n")).toBe(true);
          expect(result.stderr).toBe("diagnostic");
        }
      },
      20000,
    );
    it("preserves stdin and arguments without leaking helper events into output", async () => {
      const { directory, supervisor } = await setup();
      const result = await supervisor.run({
        executable: process.execPath,
        args: [
          "-e",
          "let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>console.log(JSON.stringify([process.argv[1],s])))",
          "a b",
        ],
        cwd: directory,
        input: "hello",
        timeoutMs: 10000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(["a b", "hello"]);
      expect(
        (await readdir(path.join(directory, "process-scopes"))).filter((name) =>
          name.endsWith(".json"),
        ),
      ).toEqual([]);
    });
    it("stops a stubborn descendant holding inherited pipes when the direct target exits", async () => {
      const { directory, supervisor } = await setup();
      const result = await supervisor.run({
        executable: process.execPath,
        args: [
          "-e",
          "const c=require('node:child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'inherit'});console.log(c.pid);setTimeout(()=>process.exit(0),100)",
        ],
        cwd: directory,
        timeoutMs: 10000,
      });
      const pid = Number(result.stdout.trim());
      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0)).toThrow();
    });
    it("cancels an active invocation and releases its reservation", async () => {
      const { directory, supervisor } = await setup();
      const controller = new AbortController();
      const running = supervisor.run({
        executable: process.execPath,
        args: ["-e", "console.log('ready');setInterval(()=>{},1000)"],
        cwd: directory,
        signal: controller.signal,
        onLine() {
          controller.abort();
        },
      });
      expect((await running).interrupted).toBe(true);
      expect(supervisor.activeReservations).toBe(0);
    });
    it("does not launch an expired target while the engine is busy", async () => {
      const { directory, supervisor, driver } = await setup();
      const launch = driver.launch.bind(driver);
      const marker = path.join(directory, "started");
      driver.launch = async (input) => {
        const scope = await launch(input);
        // The driver sends launch on spawn. Delay the engine's timeout callback
        // until after the independent watchdog has had time to start its runner.
        scope.child.once("spawn", () =>
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500),
        );
        return scope;
      };
      const result = await supervisor.run({
        executable: process.execPath,
        args: [
          "-e",
          'require("node:fs").writeFileSync(process.argv[1],"started");setInterval(()=>{},1000)',
          marker,
        ],
        cwd: directory,
        timeoutMs: 100,
      });
      expect(result.timedOut).toBe(true);
      expect(await readdir(directory)).not.toContain("started");
      expect(supervisor.activeReservations).toBe(0);
    }, 15000);
    it("settles cancellation during watchdog initialization without launching the target", async () => {
      const { directory, supervisor } = await setup();
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await supervisor.run({
          executable: process.execPath,
          args: [
            "-e",
            "console.log('unexpected target');setInterval(()=>{},1000)",
          ],
          cwd: directory,
          timeoutMs: 1,
        });
        expect(result.timedOut).toBe(true);
        expect(result.stdout).toBe("");
        expect(supervisor.activeReservations).toBe(0);
      }
    }, 15000);
    it("recovers an exited watchdog before its parent reaps it", async () => {
      const { directory, supervisor } = await setup();
      // Keep the fixture parent in a synchronous read until recovery has finished.
      const parent = spawn(process.execPath, [
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ["-e", ""]);
         require("node:fs").writeSync(1, String(child.pid));
         require("node:fs").readFileSync(0);`,
      ]);
      const closed = once(parent, "close");
      try {
        const [data] = await once(parent.stdout, "data");
        const pid = Number(data);
        expect(pid).toBeGreaterThan(1);
        const snapshot = () =>
          execFileSync(
            "/bin/ps",
            ["-p", String(pid), "-o", "state=", "-o", "lstart="],
            {
              encoding: "utf8",
              env: { LC_ALL: "C", TZ: "UTC" },
              timeout: 2000,
            },
          )
            .trim()
            .split(/\s+/);
        await expect.poll(() => snapshot()[0]).toMatch(/^Z/);
        const [, ...started] = snapshot();
        const id = randomUUID();
        const filename = path.join(directory, "process-scopes", `${id}.json`);
        await writeFile(
          filename,
          JSON.stringify({
            version: 1,
            kind: "posix",
            id,
            state: "cleaned",
            watchdogPid: pid,
            watchdogStarted: started.join(" "),
          }),
        );
        expect(await supervisor.recover()).toEqual({ recovered: 1 });
        expect(snapshot()[0]).toMatch(/^Z/);
        await expect(readFile(filename)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        parent.stdin.end();
        await closed;
      }
    });
    it("rejects a recovery record pointing at an unrelated live process", async () => {
      const { directory } = await setup();
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(()=>{},1000)"],
        { stdio: "ignore" },
      );
      await once(child, "spawn");
      cleanup.push(async () => {
        child.kill("SIGKILL");
        await once(child, "exit");
      });
      const id = randomUUID();
      const filename = path.join(directory, "process-scopes", `${id}.json`);
      await writeFile(
        filename,
        JSON.stringify({
          version: 1,
          kind: "posix",
          id,
          state: "running",
          watchdogPid: child.pid,
          watchdogStarted: (await processIdentity(child.pid!))!.started,
        }),
      );
      await expect(new PosixProcessDriver(directory).recover()).rejects.toThrow(
        "identity changed",
      );
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
      expect(await readFile(filename, "utf8")).toContain(id);
    });
    it("bounds output and timeout through the shared coordinator", async () => {
      const { directory, supervisor } = await setup();
      const output = await supervisor.run({
        executable: process.execPath,
        args: [
          "-e",
          "process.stdout.write('x'.repeat(10000));setInterval(()=>{},1000)",
        ],
        cwd: directory,
        maxOutputBytes: 128,
      });
      expect(output.outputLimited).toBe(true);
      expect(Buffer.byteLength(output.stdout)).toBeLessThanOrEqual(128);
      const timeout = await supervisor.run({
        executable: process.execPath,
        args: ["-e", "setInterval(()=>{},1000)"],
        cwd: directory,
        timeoutMs: 1000,
      });
      expect(timeout.timedOut).toBe(true);
      expect(supervisor.activeReservations).toBe(0);
    }, 15000);
    it("stops its process group when the engine IPC connection disappears", async () => {
      const { directory } = await setup();
      const driver = new PosixProcessDriver(directory);
      const id = randomUUID();
      await driver.prepare(id);
      const scope = await driver.launch({
        id,
        executable: process.execPath,
        args: ["-e", "console.log(process.pid);setInterval(()=>{},1000)"],
        cwd: directory,
        env: inheritedEnvironment(),
        processLimit: 4,
        deadlineMs: monotonicMs() + 10000,
      });
      const exited = once(scope.child, "exit");
      const [output] = await once(scope.child.stdout, "data");
      const pid = Number(String(output).trim());
      scope.child.disconnect();
      await exited;
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0)).toThrow();
      await driver.cleanup(id);
    }, 15000);
    it("recovers a frozen watchdog before deleting its ownership record", async () => {
      const { directory } = await setup();
      const driver = new PosixProcessDriver(directory);
      const id = randomUUID();
      await driver.prepare(id);
      const scope = await driver.launch({
        id,
        executable: process.execPath,
        args: ["-e", "console.log('ready');setInterval(()=>{},1000)"],
        cwd: directory,
        env: inheritedEnvironment(),
        processLimit: 4,
        deadlineMs: monotonicMs() + 10000,
      });
      const exited = once(scope.child, "exit");
      await once(scope.child.stdout, "data");
      const lease = await readLease(
        path.join(directory, "process-scopes", `${id}.json`),
      );
      process.kill(lease.watchdogPid!, "SIGSTOP");
      await driver.cleanup(id);
      expect(() => process.kill(lease.watchdogPid!, 0)).toThrow();
      await exited;
    }, 15000);
  },
);
