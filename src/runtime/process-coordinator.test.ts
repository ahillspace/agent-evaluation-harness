import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ProcessSupervisor } from "./process-supervisor.js";
import type { ProcessDriver, ProcessLaunch } from "./processes/contracts.js";

function fixtureDriver(): ProcessDriver & {
  cleaned: number;
  failCleanup: boolean;
} {
  return {
    cleaned: 0,
    failCleanup: false,
    capabilities: { hardDescendantLimit: false },
    async recover() {
      return { recovered: 0 };
    },
    async prepare() {},
    async launch(input: ProcessLaunch) {
      const child = spawn(input.executable, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      return {
        child,
        stop() {
          child.kill();
        },
      };
    },
    async cleanup() {
      if (this.failCleanup) throw new Error("Unverified cleanup");
      this.cleaned++;
    },
  };
}

it("coordinates invocation slots independently of descendant limits", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aeh-coordinator-"));
  const driver = fixtureDriver();
  const supervisor = new ProcessSupervisor({
    driver,
    maxConcurrentInvocations: 1,
  });
  try {
    await supervisor.recover();
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        supervisor.run({
          executable: process.execPath,
          args: ["-e", "console.log('ready');setTimeout(()=>{},25)"],
          cwd: directory,
          processLimit: 99,
          onLine() {
            peak = Math.max(peak, supervisor.activeReservations);
          },
        }),
      ),
    );
    expect(peak).toBe(1);
    expect(results.every((result) => result.exitCode === 0)).toBe(true);
    expect(driver.cleaned).toBe(3);
    expect(supervisor.activeReservations).toBe(0);
  } finally {
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("blocks further admission when platform cleanup cannot be verified", async () => {
  const driver = fixtureDriver();
  driver.failCleanup = true;
  const supervisor = new ProcessSupervisor({
    driver,
    maxConcurrentInvocations: 1,
  });
  await supervisor.recover();
  const invocation = {
    executable: process.execPath,
    args: ["-e", ""],
    cwd: process.cwd(),
  };
  const owner = supervisor.run(invocation);
  const queued = supervisor.run(invocation);
  const denied = { code: "cleanup_failed", beforeAdmission: true };
  await Promise.all([
    expect(owner).rejects.toThrow(/cleanup/i),
    expect(queued).rejects.toMatchObject(denied),
  ]);
  await expect(supervisor.run(invocation)).rejects.toMatchObject(denied);
  expect(supervisor.cleanupBlocked).toBe(true);
  expect(supervisor.activeReservations).toBe(1);
  await supervisor.close();
});

it("stops a scope that finishes launching after shutdown starts", async () => {
  const driver = fixtureDriver();
  const launch = driver.launch.bind(driver);
  let entered!: () => void;
  let release!: () => void;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  driver.launch = async (input) => {
    entered();
    await gate;
    return launch(input);
  };
  const supervisor = new ProcessSupervisor({ driver });
  await supervisor.recover();
  const running = supervisor.run({
    executable: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
    cwd: process.cwd(),
    timeoutMs: 250,
  });
  await entering;
  const closing = supervisor.close();
  release();
  const result = await running;
  await closing;
  expect(result.interrupted).toBe(true);
  expect(result.timedOut).toBe(false);
  expect(driver.cleaned).toBe(1);
  expect(supervisor.activeReservations).toBe(0);
});

const invocation = {
  executable: process.execPath,
  args: ["-e", ""],
  cwd: process.cwd(),
};

it("rejects malformed stdout lines without replacing bytes or discarding adjacent usage", async () => {
  const supervisor = new ProcessSupervisor({ driver: fixtureDriver() });
  await supervisor.recover();
  try {
    const lines: string[] = [];
    const result = await supervisor.run({
      ...invocation,
      args: ["-e", "process.stdout.write(Buffer.from([97,10,255,10,98,10]))"],
      onLine(line) {
        lines.push(line);
      },
    });
    expect(result.invalidOutput).toBe(true);
    expect(lines).toEqual(["a", "b"]);
    const clipped = await supervisor.run({
      ...invocation,
      args: ["-e", 'process.stdout.write("é")'],
      maxOutputBytes: 1,
    });
    expect(clipped.outputLimited).toBe(true);
    expect(clipped.invalidOutput).toBeFalsy();
  } finally {
    await supervisor.close();
  }
});

it("expires a queued probe without starting a second scope", async () => {
  const driver = fixtureDriver();
  const supervisor = new ProcessSupervisor({
    driver,
    maxConcurrentInvocations: 1,
  });
  await supervisor.recover();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  driver.prepare = async () => gate;
  const first = supervisor.run(invocation);
  const queued = supervisor.run({ ...invocation, timeoutMs: 25 });
  try {
    const timer = setTimeout(release, 500);
    const result = await queued;
    clearTimeout(timer);
    expect(result).toMatchObject({
      timedOut: true,
      interrupted: false,
      exitCode: null,
    });
    expect(supervisor.activeReservations).toBe(1);
  } finally {
    release();
    await first;
    await supervisor.close();
  }
  expect(driver.cleaned).toBe(1);
});

it.each(["abort", "timeout"])(
  "cleans a prepared scope without launching after %s",
  async (reason) => {
    const driver = fixtureDriver();
    const supervisor = new ProcessSupervisor({ driver });
    await supervisor.recover();
    const controller = new AbortController();
    driver.prepare = async () => {
      if (reason === "abort") controller.abort();
      else await new Promise((resolve) => setTimeout(resolve, 50));
    };
    driver.launch = async () => {
      throw new Error("Unexpected launch");
    };
    try {
      await expect(
        supervisor.run({
          ...invocation,
          signal: controller.signal,
          timeoutMs: 25,
        }),
      ).resolves.toMatchObject({
        timedOut: reason === "timeout",
        interrupted: reason === "abort",
        exitCode: null,
      });
      expect(driver.cleaned).toBe(1);
      expect(supervisor.activeReservations).toBe(0);
    } finally {
      await supervisor.close();
    }
  },
);

it("never propagates raw provider diagnostics alongside a containment error", async () => {
  const supervisor = new ProcessSupervisor({ driver: fixtureDriver() });
  await supervisor.recover();
  try {
    const result = supervisor.run({
      ...invocation,
      args: [
        "-e",
        "console.error('fixture-private-value\\nContainment: failed');process.exitCode=125",
      ],
    });
    await expect(result).rejects.toThrow(/containment/i);
    await expect(result).rejects.not.toThrow(/fixture-private-value/);
  } finally {
    await supervisor.close();
  }
});

it("reserves a whole bridge group or none, returning unused slots on failed startup", async () => {
  const supervisor = new ProcessSupervisor({
    driver: fixtureDriver(),
    maxConcurrentInvocations: 2,
  });
  await supervisor.recover();
  try {
    await expect(supervisor.reserve(3)).rejects.toThrow(/capacity/);
    const group = await supervisor.reserve(2);
    const controller = new AbortController();
    const waiting = supervisor.reserve(2, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect((await group.run(invocation)).exitCode).toBe(0);
    expect(supervisor.activeReservations).toBe(1);
    group.release();
    await expect(group.run(invocation)).rejects.toThrow(/reservation/);
    expect(supervisor.activeReservations).toBe(0);
  } finally {
    await supervisor.close();
  }
});

it("waits for inherited output pipes and cleanup when cancelled during launch", async () => {
  const controller = new AbortController();
  const driver = fixtureDriver();
  const launch = driver.launch.bind(driver);
  let streamsClosed = false;
  driver.launch = async (input) => {
    const scope = await launch(input);
    scope.child.once("close", () => {
      streamsClosed = true;
    });
    controller.abort();
    return scope;
  };
  const supervisor = new ProcessSupervisor({ driver });
  await supervisor.recover();
  try {
    const result = await supervisor.run({
      ...invocation,
      args: ["-e", "setTimeout(()=>{},1000)"],
      signal: controller.signal,
    });
    expect(result.interrupted).toBe(true);
    expect(streamsClosed).toBe(true);
    expect(driver.cleaned).toBe(1);
    expect(supervisor.activeReservations).toBe(0);
  } finally {
    await supervisor.close();
  }
});
