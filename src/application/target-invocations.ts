import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { jsonSchema, targetSchema, type RuntimePort } from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { isCleanupAdmissionError } from "../contracts/execution-failure.js";
import { AppError } from "../domain/errors.js";
import type { Database } from "../storage/database.js";

const checkpointSchema = z
  .object({
    version: z.literal(1),
    attemptId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    target: targetSchema,
    checkpoint: jsonSchema,
  })
  .strict();

/** Durable resource ownership is separate from immutable answer evidence. */
export class TargetInvocations {
  private readonly directory: string;
  private readonly cleanupBlocked = new AbortController();
  constructor(
    directory: string,
    private readonly runtime: Pick<
      RuntimePort,
      "execute" | "recoverTarget" | "targetCleanupBlocked"
    >,
  ) {
    this.directory = join(directory, "target-invocations");
  }
  isCleanupBlocked(): boolean {
    return (
      this.cleanupBlocked.signal.aborted ||
      this.runtime.targetCleanupBlocked === true
    );
  }
  private blockAdmission(): void {
    this.cleanupBlocked.abort(
      Object.assign(
        new AppError(
          "cleanup_failed",
          "Target cleanup requires recovery before new work.",
        ),
        { beforeAdmission: true },
      ),
    );
  }
  async recover(db: Database): Promise<void> {
    const files = await readdir(this.directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const journals = new Set(
      files
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -5)),
    );
    const running = new Map(
      db
        .list("attempt", { status: "running" })
        .map((attempt) => [attempt.id, attempt]),
    );
    const failures: unknown[] = [];
    // A journal may be newer than SQLite. Never fall back to an older checkpoint
    // after a failed recovery, and give every independent session a cleanup attempt.
    for (const id of new Set([...journals, ...running.keys()])) {
      try {
        const attempt = running.get(id);
        const filename = join(this.directory, `${id}.json`);
        let report;
        if (journals.has(id)) {
          const record = checkpointSchema.parse(
            JSON.parse(await readFile(filename, "utf8")),
          );
          if (record.attemptId !== id)
            throw new AppError(
              "cleanup_failed",
              "Target checkpoint identity does not match its file.",
            );
          report = await this.runtime.recoverTarget(
            record.target,
            record.checkpoint,
          );
        } else {
          if (attempt?.adapterCheckpoint === undefined) continue;
          const run = db.require("run", attempt.runId);
          report = await this.runtime.recoverTarget(
            savedTarget(run.manifest),
            attempt.adapterCheckpoint,
          );
        }
        if (report.cleanup !== "complete")
          throw new AppError(
            "cleanup_failed",
            "Target resource recovery requires attention before new work.",
          );
        // Persist the resolution before dropping its journal, even if startup
        // will be blocked by a different session.
        if (attempt)
          db.update("attempt", {
            ...attempt,
            adapterCheckpoint: undefined,
            remoteCompletion: report.remoteCompletion,
          });
        if (journals.has(id)) await rm(filename);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw Object.assign(
        new AggregateError(
          failures,
          "Multiple target checkpoints require recovery before new work.",
        ),
        { code: "cleanup_failed" },
      );
  }
  async execute(input: Parameters<RuntimePort["execute"]>[0]) {
    if (!/^[a-zA-Z0-9_-]+$/.test(input.attemptId))
      throw new Error("Invalid invocation ID.");
    this.cleanupBlocked.signal.throwIfAborted();
    const filename = join(this.directory, `${input.attemptId}.json`);
    let checkpointed = false;
    let unresolved = false;
    let settlement: Promise<void> | undefined;
    // Share the same removal with a runtime that holds capacity through settlement.
    const settleCheckpoint = () =>
      (settlement ??= checkpointed
        ? rm(filename, { force: true })
        : Promise.resolve());
    try {
      const output = await this.runtime.execute({
        ...input,
        settleCheckpoint,
        admissionSignal: input.admissionSignal
          ? AbortSignal.any([input.admissionSignal, this.cleanupBlocked.signal])
          : this.cleanupBlocked.signal,
        checkpoint: async (value) => {
          input.signal.throwIfAborted();
          const record = checkpointSchema.parse({
            version: 1,
            attemptId: input.attemptId,
            target: input.target,
            checkpoint: value,
          });
          await mkdir(this.directory, { recursive: true });
          await writeFile(`${filename}.pending`, JSON.stringify(record), {
            mode: 0o600,
          });
          await rename(`${filename}.pending`, filename);
          checkpointed = true;
          await input.checkpoint(value);
        },
      });
      unresolved = output.cleanup === "unavailable";
      return output;
    } catch (error) {
      // Other adapter rejections guarantee resource cleanup.
      unresolved =
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "cleanup_failed" &&
        !isCleanupAdmissionError(error);
      throw error;
    } finally {
      if (unresolved) this.blockAdmission();
      else if (checkpointed) {
        try {
          await settleCheckpoint();
        } catch {
          // Report cleanup separately without replacing the adapter's answer or failure.
          this.blockAdmission();
          input.onEvent({
            type: "target.cleanup.unavailable",
            message:
              "The target checkpoint could not be removed. Restart the engine to recover before starting more work.",
          });
        }
      }
    }
  }
}
