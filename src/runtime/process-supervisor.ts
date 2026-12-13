import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { inheritedEnvironment, resolveCommand } from "./commands.js";
import { monotonicMs, type ProcessDriver } from "./processes/contracts.js";

export interface ProcessSpec {
  executable: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  input?: string;
  keepStdinOpen?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  processLimit?: number;
  signal?: AbortSignal;
  admissionSignal?: AbortSignal;
  beforeAdmission?(): void;
  /** Called before cleanup, even when cleanup prevents returning a result. */
  onIncompleteOutput?(): void;
  onLine?: (line: string, write: (line: string) => void) => void;
}
export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  interrupted: boolean;
  timedOut: boolean;
  outputLimited: boolean;
  invalidOutput?: boolean;
  durationMs: number;
}

/** Coordinates runtime invocations through owned process scopes. */
export class ProcessSupervisor {
  private reserved = 0;
  private readonly waiters = new Set<() => void>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly active = new Map<string, () => void>();
  private ready = false;
  private closed = false;
  private poisoned = false;
  readonly maxConcurrentInvocations: number;
  private readonly driver: ProcessDriver;

  constructor(options: {
    driver: ProcessDriver;
    maxConcurrentInvocations?: number;
  }) {
    this.driver = options.driver;
    this.maxConcurrentInvocations = options.maxConcurrentInvocations ?? 4;
    if (
      !Number.isInteger(this.maxConcurrentInvocations) ||
      this.maxConcurrentInvocations < 1
    )
      throw new Error("Invalid invocation capacity.");
  }
  get activeReservations(): number {
    return this.reserved;
  }
  get cleanupBlocked(): boolean {
    return this.poisoned;
  }
  private requireAdmission() {
    if (this.poisoned)
      throw Object.assign(
        new Error(
          "Process cleanup is unresolved. Restart before admitting local work.",
        ),
        { code: "cleanup_failed", beforeAdmission: true },
      );
    if (this.closed) throw new Error("Process admission is closed.");
  }

  async recover(): Promise<{ recovered: number }> {
    if (this.reserved) throw new Error("Cannot recover active process scopes.");
    const report = await this.driver.recover();
    this.ready = true;
    return report;
  }

  private async acquire(cost: number, signal?: AbortSignal): Promise<void> {
    if (!this.ready)
      throw new Error("Recover process scopes before starting runtime work.");
    if (
      !Number.isInteger(cost) ||
      cost < 1 ||
      cost > this.maxConcurrentInvocations
    )
      throw new Error(
        "The requested process scope exceeds the invocation capacity.",
      );
    while (this.reserved + cost > this.maxConcurrentInvocations) {
      signal?.throwIfAborted();
      this.requireAdmission();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiters.delete(wake);
          reject(signal?.reason ?? new Error("Interrupted."));
        };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
    signal?.throwIfAborted();
    this.requireAdmission();
    this.reserved += cost;
  }

  private release(count: number) {
    this.reserved -= count;
    for (const wake of [...this.waiters]) wake();
  }

  /** Claim a complete set before any long-lived bridge starts waiting for its peers. */
  async reserve(count: number, signal?: AbortSignal) {
    await this.acquire(count, signal);
    let remaining = count;
    return {
      run: (spec: ProcessSpec) =>
        this.start(spec, () => {
          if (!remaining)
            throw new Error("No process slots left in this reservation.");
          remaining--;
        }),
      // A started scope returns its own slot only after verified cleanup.
      release: () => {
        this.release(remaining);
        remaining = 0;
      },
    };
  }

  run(spec: ProcessSpec): Promise<ProcessResult> {
    return this.start(spec);
  }

  private async start(
    spec: ProcessSpec,
    claim?: () => void,
  ): Promise<ProcessResult> {
    this.requireAdmission();
    const limit = spec.processLimit ?? 12;
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error("Invalid process scope limit.");
    const started = monotonicMs();
    const timeoutMs = spec.timeoutMs ?? 120_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = spec.signal
      ? AbortSignal.any([spec.signal, timeout])
      : timeout;
    const stopped = (timedOut: boolean): ProcessResult => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      outputLimited: false,
      timedOut,
      interrupted: !timedOut,
      durationMs: Math.round(monotonicMs() - started),
    });
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.inflight.add(done);
    try {
      if (claim) claim();
      else {
        try {
          await this.acquire(
            1,
            spec.admissionSignal
              ? AbortSignal.any([signal, spec.admissionSignal])
              : signal,
          );
        } catch (error) {
          if (timeout.aborted && error === timeout.reason) return stopped(true);
          throw error;
        }
      }
      const id = randomUUID();
      try {
        await this.driver.prepare(id);
      } catch (error) {
        // No child can exist until a complete initial lease has been published.
        this.release(1);
        throw error;
      }
      try {
        this.requireAdmission();
        // Halt and Cancel also interrupt execution. Until launch, preserve the admission refusal.
        spec.admissionSignal?.throwIfAborted();
        if (signal.aborted)
          return stopped(timeout.aborted && signal.reason === timeout.reason);
        if (monotonicMs() - started >= timeoutMs) return stopped(true);
        spec.beforeAdmission?.();
        return await this.spawnScope(
          { ...spec, signal, timeoutMs },
          limit,
          id,
          started,
          timeout,
        );
      } finally {
        await this.cleanup(id);
      }
    } finally {
      this.inflight.delete(done);
      finish();
    }
  }

  private async cleanup(id: string) {
    this.active.delete(id);
    try {
      await this.driver.cleanup(id);
    } catch {
      this.poisoned = true;
      this.release(0);
      throw Object.assign(
        new Error("Process cleanup failed. Runtime admissions are stopped."),
        { code: "cleanup_failed" },
      );
    }
    this.release(1);
  }

  private async spawnScope(
    spec: ProcessSpec & { timeoutMs: number },
    limit: number,
    id: string,
    started: number,
    timeout: AbortSignal,
  ): Promise<ProcessResult> {
    const env = { ...inheritedEnvironment(), ...spec.env };
    const command = resolveCommand(spec.executable, spec.args, env);
    let interrupted = false,
      timedOut = false,
      invalidOutput = false,
      incompleteTail = false,
      outputLimited = false;
    let captured = 0,
      stdout = "",
      stderr = "";
    let callbackError: unknown;
    const maximum = spec.maxOutputBytes ?? 4 * 1024 * 1024;
    const scope = await this.driver.launch({
      id,
      executable: command.executable,
      args: command.args,
      cwd: spec.cwd,
      env,
      processLimit: limit,
      deadlineMs: started + spec.timeoutMs,
    });
    const child = scope.child;
    const stop = () => scope.stop();
    const abort = () => {
      timedOut = timeout.aborted && spec.signal?.reason === timeout.reason;
      interrupted = !timedOut;
      stop();
    };
    this.active.set(id, abort);
    const write = (line: string) => {
      if (!child.stdin.destroyed) child.stdin.write(line);
    };
    child.stdin.on("error", () => {
      /* A target can close input before cancellation settles. */
    });
    const emit = (line: string) => {
      if (callbackError) return;
      try {
        spec.onLine?.(line, write);
      } catch (error) {
        callbackError = error;
        stop();
      }
    };
    // Decode complete protocol lines so a corrupt packet cannot rewrite a
    // verdict or discard valid usage packets from the same read.
    const stdoutDecoder = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    });
    const pending: Buffer[] = [];
    const decodeLine = (bytes: Buffer, terminated: boolean) => {
      let text: string;
      try {
        text = stdoutDecoder.decode(bytes);
      } catch {
        if (!terminated && (outputLimited || timedOut || interrupted)) {
          // Keep the original stop reason while reporting lost protocol bytes.
          incompleteTail = true;
          return;
        }
        invalidOutput = true;
        stop();
        return;
      }
      stdout += text;
      if (terminated) stdout += "\n";
      if (!invalidOutput || !spec.keepStdinOpen)
        emit(terminated ? text.replace(/\r$/, "") : text);
    };
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer) => {
      const available = Math.max(0, maximum - captured);
      const bytes = chunk.subarray(0, available);
      captured += bytes.length;
      let start = 0;
      let newline: number;
      while ((newline = bytes.indexOf(10, start)) >= 0) {
        const part = bytes.subarray(start, newline);
        decodeLine(
          pending.length ? Buffer.concat([...pending, part]) : part,
          true,
        );
        pending.length = 0;
        start = newline + 1;
      }
      if (start < bytes.length) pending.push(bytes.subarray(start));
      if (chunk.length > available) {
        outputLimited = true;
        stop();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const available = Math.max(0, maximum - captured);
      stderr += stderrDecoder.write(chunk.subarray(0, available));
      captured += Math.min(available, chunk.length);
      if (chunk.length > available) {
        outputLimited = true;
        stop();
      }
    });
    spec.signal?.addEventListener("abort", abort, { once: true });
    // Shutdown can start while the platform driver is still launching the scope.
    if (spec.signal?.aborted || this.closed || this.poisoned) abort();
    try {
      const completion = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (spec.keepStdinOpen) {
        if (spec.input) write(spec.input);
      } else child.stdin.end(spec.input);
      const exitCode = await completion;
      if (pending.length) decodeLine(Buffer.concat(pending), false);
      stderr += stderrDecoder.end();
      if (callbackError) throw callbackError;
      if (exitCode === 125 && stderr.includes("Containment:"))
        throw new Error(
          "Process containment failed. Check the native process helper.",
        );
      return {
        exitCode,
        stdout,
        stderr,
        interrupted,
        timedOut,
        outputLimited,
        invalidOutput,
        durationMs: Math.round(monotonicMs() - started),
      };
    } finally {
      spec.signal?.removeEventListener("abort", abort);
      if (outputLimited || invalidOutput || incompleteTail)
        spec.onIncompleteOutput?.();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const wake of [...this.waiters]) wake();
    const active = [...this.active.values()];
    for (const stop of active) stop();
    await Promise.all([...this.inflight]);
  }
}
