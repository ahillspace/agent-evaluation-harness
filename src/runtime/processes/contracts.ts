import type { ChildProcessWithoutNullStreams } from "node:child_process";

// performance.now() has a different origin in every process.
export function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export interface ProcessLaunch {
  id: string;
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  processLimit: number;
  /** Monotonic expiry shared across the supervisor and its local helpers. */
  deadlineMs: number;
}

export interface ProcessScope {
  child: ChildProcessWithoutNullStreams;
  stop(): void;
}

/** Platform infrastructure only; product lifecycle remains in application services. */
export interface ProcessDriver {
  readonly capabilities: { hardDescendantLimit: boolean };
  recover(): Promise<{ recovered: number }>;
  prepare(id: string): Promise<void>;
  launch(input: ProcessLaunch): Promise<ProcessScope>;
  cleanup(id: string): Promise<void>;
}
