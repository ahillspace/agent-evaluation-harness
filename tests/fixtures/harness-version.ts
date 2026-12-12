import type { ProcessResult } from "../../src/runtime/process-supervisor.js";

export const supportedVersion: ProcessResult = {
  stdout: "2.3.2",
  stderr: "",
  exitCode: 0,
  durationMs: 1,
  interrupted: false,
  timedOut: false,
  outputLimited: false,
};
