import { compareRuns } from "./comparisons.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  commandSchemas,
  type CommandInput,
  type CommandName,
  type CommandResultMap,
  type RunView,
  type RuntimePort,
  type WorkspaceView,
} from "../contracts.js";
import { AppError } from "../domain/errors.js";
import { Database } from "../storage/database.js";
import { acquireOwnerLock } from "../storage/owner-lock.js";
import {
  AssessmentPassService,
  reviewVersion,
  selectedPassId,
} from "./assessment-passes.js";
import { BankFindingService } from "./bank-findings.js";
import { UsageProjection } from "./usage-projection.js";
import { runPerformance } from "./performance.js";
import { RunMetricsProjection } from "./run-metrics.js";
import { CatalogService } from "./catalog.js";
import { EvaluationService } from "./evaluations.js";
import { ResearchService } from "./research.js";
import { RunService, samplePublished } from "./runs.js";
import { JevService } from "./jev.js";
import { savedTarget } from "../contracts/targets.js";

export interface Application {
  execute<K extends CommandName>(
    operation: K,
    input: CommandInput<K>,
  ): Promise<CommandResultMap[K]>;
  execute(operation: string, input: unknown): Promise<unknown>;
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
}
async function dispose(
  actions: Array<() => void | Promise<void>>,
  ...errors: unknown[]
): Promise<void> {
  const initialFailures = errors.length;
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (initialFailures && errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(
      errors,
      "Engine cleanup failed. Inspect the collected errors before restarting.",
    );
}
export async function createApplication(options: {
  dataDirectory: string;
  runtime: RuntimePort;
}): Promise<Application> {
  await mkdir(options.dataDirectory, { recursive: true, mode: 0o700 });
  const releaseLock = await acquireOwnerLock(options.dataDirectory);
  const runtime = options.runtime;
  let database: Database | undefined;
  try {
    database = new Database(join(options.dataDirectory, "workspace.sqlite"));
    runtime.externalTargets.setSnapshotReaders(
      database.externalRunTargets.bind(database),
      (attemptId) => samplePublished(options.dataDirectory, attemptId),
    );
    const recovery = await runtime.recover();
    if (recovery.errors.length)
      throw new AppError(
        "cleanup_failed",
        `Process recovery failed: ${recovery.errors.join("; ")}`,
      );
  } catch (error) {
    await dispose(
      [() => runtime.close(), () => database?.close(), releaseLock],
      error,
    );
    throw error;
  }
  const db = database;
  const catalog = new CatalogService(db);
  const evaluations = new EvaluationService(db);
  const usage = new UsageProjection(
    db,
    runtime.normalizeRecordedUsage?.bind(runtime),
  );
  const jev = new JevService(db, runtime, usage);
  const passes = new AssessmentPassService(
    db,
    evaluations,
    jev,
    runtime,
    options.dataDirectory,
  );
  const findings = new BankFindingService(db, catalog, passes);
  const metrics = new RunMetricsProjection(
    db,
    runtime.summarizeActivity?.bind(runtime),
  );
  /** The full metric catalog is projected only for one run's detail, never for lists. */
  const detailed = (view: RunView) => {
    const assessmentPasses = passes.list(view);
    const selectedAssessmentPassId = selectedPassId(view.run);
    const selected = assessmentPasses.find(
      (pass) => pass.id === selectedAssessmentPassId,
    );
    return {
      ...view,
      assessmentPasses,
      selectedAssessmentPassId,
      ...metrics.project(view, selected),
    };
  };
  const runs = new RunService(
    db,
    runtime,
    evaluations,
    options.dataDirectory,
    jev,
    usage,
  );
  const research = new ResearchService(
    db,
    runtime,
    runs,
    evaluations,
    options.dataDirectory,
    usage,
  );
  try {
    await jev.recover();
    await runs.recover();
    await evaluations.recover();
    passes.recover();
    research.recover();
  } catch (error) {
    await dispose(
      [() => runtime.close(), () => db.close(), releaseLock],
      error,
    );
    throw error;
  }
  let closed = false;
  const shutdownController = new AbortController();
  const admitted = new Set<Promise<unknown>>();
  let shutdown: Promise<void> | undefined;
  function listRuns(limit = 100, offset = 0) {
    const records = db.runListings(limit, offset);
    const items = records.map((run) => {
      const target = savedTarget(run.manifest);
      const evidence = runs.evidence(run);
      const assessmentPasses = passes.summaries(evidence);
      const selectedAssessmentPassId = selectedPassId(run);
      const selectedAssessment = assessmentPasses.find(
        (pass) => pass.id === selectedAssessmentPassId,
      );
      const { results } = evidence;
      if (!selectedAssessment)
        throw new AppError(
          "evidence_unavailable",
          "The selected assessment is unavailable.",
        );
      return {
        id: run.id,
        assessmentPasses,
        selectedAssessmentPassId,
        performance: runPerformance(db, evidence),
        name: run.name,
        status: run.status,
        createdAt: run.createdAt,
        ...(run.retryOf ? { retryOf: run.retryOf } : {}),
        bankName: run.manifest.bank.name,
        bankId: run.manifest.bank.bankId,
        model: target.kind === "managed" ? target.agent.model : null,
        harness: target.kind === "managed" ? target.agent.harness : null,
        target,
        completed: results.filter((r) => r.status === "completed").length,
        failed: results.filter((r) => r.status === "failed").length,
        graded: selectedAssessment.coverage.judged,
        unscorable: selectedAssessment.coverage.excluded,
        total: results.length,
        accuracy: selectedAssessment.accuracy,
        ...(run.researchSessionId
          ? { researchSessionId: run.researchSessionId }
          : {}),
      };
    });
    const total = db.count("run");
    return {
      runs: items,
      total,
      nextOffset: offset + items.length < total ? offset + items.length : null,
    };
  }
  async function workspace(): Promise<WorkspaceView> {
    const summaries = listRuns();
    return {
      workspaceId: db.workspaceId(),
      banks: db.bankSummaries(),
      runs: summaries.runs,
      totalRuns: summaries.total,
      blueprints: db.list("blueprint"),
      researchSessions: db.researchSessions(),
      connections: await runtime.listConnections(),
      connectionCleanupWarning:
        [
          runtime.connectionCleanupWarning,
          runtime.externalTargets.cleanupWarning,
        ]
          .filter(Boolean)
          .join(" ") || undefined,
    };
  }
  function execute<K extends CommandName>(
    operation: K,
    input: CommandInput<K>,
  ): Promise<CommandResultMap[K]>;
  function execute(operation: string, input: unknown): Promise<unknown>;
  function execute(operation: string, input: unknown): Promise<unknown> {
    if (closed)
      return Promise.reject(
        new AppError("unavailable", "The engine has closed."),
      );
    const task = dispatch(operation, input);
    admitted.add(task);
    void task.then(
      () => admitted.delete(task),
      () => admitted.delete(task),
    );
    return task;
  }
  async function dispatch(operation: string, input: unknown): Promise<unknown> {
    if (!Object.hasOwn(commandSchemas, operation))
      throw new AppError(
        "unknown_operation",
        `Unknown operation: ${operation}`,
      );
    const command = operation as CommandName;
    switch (command) {
      case "runs.assess":
        return passes.create(
          commandSchemas["runs.assess"].parse(input),
          shutdownController.signal,
        );
      case "runs.assessment":
      case "runs.export-assessment": {
        const value = commandSchemas[command].parse(input);
        const pass = passes.get(value.runId, value.passId);
        const version = command === "runs.assessment" && reviewVersion(pass);
        return version ? { ...pass, reviewVersion: version } : pass;
      }
      case "runs.select-assessment": {
        const value = commandSchemas[command].parse(input);
        return passes.select(value.runId, value.passId);
      }
      case "runs.retry-assessment":
        return passes.retry(
          commandSchemas[command].parse(input),
          shutdownController.signal,
        );
      case "runs.reproject-jev":
        return passes.reprojectJev(commandSchemas[command].parse(input));
      case "runs.review-assessment":
        return passes.review(commandSchemas[command].parse(input));
      case "banks.findings":
        return findings.list(commandSchemas[command].parse(input).bankId);
      case "banks.report-finding":
        return findings.report(commandSchemas[command].parse(input));
      case "banks.resolve-finding":
        return findings.resolve(commandSchemas[command].parse(input));
      case "jev.profiles.publish":
        return jev.publishProfile(
          commandSchemas["jev.profiles.publish"].parse(input),
        );
      case "jev.profiles.activate": {
        const value = commandSchemas["jev.profiles.activate"].parse(input);
        return jev.activate(value.bankId, value.profileRevisionId);
      }
      case "jev.preview":
        return jev.preview(
          commandSchemas["jev.preview"].parse(input),
          shutdownController.signal,
        );
      case "jev.publish":
        return jev.publish(
          commandSchemas["jev.publish"].parse(input).assessmentId,
        );
      case "jev.get":
        return db.require(
          "jevAssessment",
          commandSchemas["jev.get"].parse(input).assessmentId,
        );
      case "workspace.get":
        commandSchemas["workspace.get"].parse(input);
        return workspace();
      case "runtime.discover":
        commandSchemas["runtime.discover"].parse(input);
        return runtime.discover(shutdownController.signal);
      case "banks.create":
        return catalog.createBank(commandSchemas["banks.create"].parse(input));
      case "banks.get": {
        const value = commandSchemas["banks.get"].parse(input);
        return {
          bank: db.require("bank", value.bankId),
          revisions: db.list("bankRevision", { bankId: value.bankId }),
          evaluatorRevisions: db.list("evaluator", { bankId: value.bankId }),
          evaluatorDrafts: db.list("evaluatorDraft", { bankId: value.bankId }),
          jevProfiles: db.list("jevProfile", { bankId: value.bankId }),
        };
      }
      case "banks.revise":
        return catalog.reviseBank(commandSchemas["banks.revise"].parse(input));
      case "banks.export": {
        const value = commandSchemas["banks.export"].parse(input);
        return db.require("bankRevision", value.bankRevisionId);
      }
      case "evaluators.draft":
        return catalog.saveDraft(
          commandSchemas["evaluators.draft"].parse(input),
        );
      case "evaluators.publish": {
        const value = commandSchemas["evaluators.publish"].parse(input);
        return catalog.publishDraft(
          value.draftId,
          value.activate,
          value.expectedVersion,
        );
      }
      case "evaluators.activate": {
        const value = commandSchemas["evaluators.activate"].parse(input);
        return catalog.activate(value.bankId, value.evaluatorRevisionId);
      }
      case "evaluators.preview": {
        const value = commandSchemas["evaluators.preview"].parse(input);
        return evaluations.preview(
          value.draftId,
          value.runIds,
          value.bankRevisionId,
          value.expectedVersion,
        );
      }
      case "evaluators.calibrate": {
        const value = commandSchemas["evaluators.calibrate"].parse(input);
        return evaluations.calibrate(
          value.draftId,
          value.bankRevisionId,
          value.expectedVersion,
        );
      }
      case "runs.launch":
        return runs.launch(commandSchemas["runs.launch"].parse(input));
      case "runs.list": {
        const value = commandSchemas["runs.list"].parse(input);
        return listRuns(value.limit, value.offset);
      }
      case "runs.get":
      case "runs.observe": {
        const value = commandSchemas[command].parse(input);
        const view = detailed(
          runs.view(value.runId, value.cursor, value.includeEvents),
        );
        if (command === "runs.get") return view;
        const { manifest: _manifest, ...run } = view.run;
        return { ...view, run };
      }
      case "runs.attempt": {
        const value = commandSchemas["runs.attempt"].parse(input);
        return runs.attempt(value.runId, value.attemptId);
      }
      case "runs.attempt-events": {
        const value = commandSchemas["runs.attempt-events"].parse(input);
        if (db.attemptRunId(value.attemptId) !== value.runId)
          throw new AppError(
            "not_found",
            "The attempt does not belong to this run.",
          );
        const events = db.events(
          { runId: value.runId, attemptId: value.attemptId },
          value.cursor,
          { limit: 200 },
        );
        return { events, cursor: events.at(-1)?.sequence ?? value.cursor };
      }
      case "runs.events": {
        const value = commandSchemas["runs.events"].parse(input);
        db.require("run", value.runId);
        const events = db.events({ runId: value.runId }, value.cursor, {
          summary: true,
          limit: 200,
        });
        return { events, cursor: events.at(-1)?.sequence ?? value.cursor };
      }
      case "runs.retry-failed":
        return runs.retryFailed(
          commandSchemas["runs.retry-failed"].parse(input),
        );
      case "runs.control": {
        const value = commandSchemas["runs.control"].parse(input);
        const run = db.require("run", value.runId);
        if (run.researchSessionId) {
          research.control(run.researchSessionId, value.action);
          return runs.view(value.runId);
        }
        return runs.control(
          value.runId,
          value.action,
          value.acknowledgeDuplicateWork,
        );
      }
      case "runs.export-agent":
        return runs.exportAgent(
          commandSchemas["runs.export-agent"].parse(input).runId,
        );
      case "runs.export-target":
        return runs.exportTarget(
          commandSchemas["runs.export-target"].parse(input).runId,
        );
      case "targets.list":
        commandSchemas[command].parse(input);
        return runtime.externalTargets.list();
      case "targets.save":
        return runtime.externalTargets.save(
          commandSchemas["targets.save"].parse(input),
        );
      case "targets.delete": {
        const { targetId, expectedRevision } =
          commandSchemas["targets.delete"].parse(input);
        const cleanup = await runtime.externalTargets.delete(
          targetId,
          expectedRevision,
        );
        return { ok: true, ...cleanup };
      }
      case "targets.preview": {
        const value = commandSchemas["targets.preview"].parse(input);
        return runtime.previewTarget(value.target, value.question);
      }
      case "targets.sample":
        return runs.sample(
          commandSchemas["targets.sample"].parse(input),
          shutdownController.signal,
        );
      case "runs.rescore": {
        const value = commandSchemas["runs.rescore"].parse(input);
        return evaluations.rescore(
          value.runId,
          value.evaluatorRevisionId,
          value.publish,
          value.bankRevisionId,
        );
      }
      case "runs.publish-score": {
        const value = commandSchemas["runs.publish-score"].parse(input);
        return evaluations.publish(value.runId, value.scoreSetId);
      }
      case "runs.review":
        return evaluations.review(commandSchemas["runs.review"].parse(input));
      case "runs.compare": {
        const value = commandSchemas["runs.compare"].parse(input);
        return compareRuns(value, db, runs, passes);
      }
      case "blueprints.save": {
        const value = commandSchemas["blueprints.save"].parse(input);
        return catalog.saveBlueprint(value.name, value.runId);
      }
      case "blueprints.delete":
        db.delete(
          "blueprint",
          commandSchemas["blueprints.delete"].parse(input).blueprintId,
        );
        return { deleted: true };
      case "connections.save":
        return runtime.saveConnection(
          commandSchemas["connections.save"].parse(input),
        );
      case "connections.delete": {
        const { connectionId, expectedRevision } =
          commandSchemas["connections.delete"].parse(input);
        const cleanup = await runtime.deleteConnection(
          connectionId,
          expectedRevision,
        );
        return { deleted: true, ...cleanup };
      }
      case "connections.test": {
        const { connectionId, expected } =
          commandSchemas["connections.test"].parse(input);
        return runtime.testConnection(
          connectionId,
          expected,
          shutdownController.signal,
        );
      }
      case "research.launch":
        return research.launch(commandSchemas["research.launch"].parse(input));
      case "research.get": {
        const value = commandSchemas["research.get"].parse(input);
        return research.view(value.sessionId, value.cursor);
      }
      case "research.turn": {
        const value = commandSchemas["research.turn"].parse(input);
        const turn = db.require("research", value.sessionId).turns[value.index];
        if (!turn)
          throw new AppError(
            "not_found",
            "The requested researcher turn does not exist.",
          );
        return turn;
      }
      case "research.control": {
        const value = commandSchemas["research.control"].parse(input);
        return research.control(value.sessionId, value.action);
      }
      case "research.evidence": {
        const value = commandSchemas["research.evidence"].parse(input);
        return research.evidence(value.sessionId, value);
      }
    }
    const unhandled: never = command;
    throw new AppError("unknown_operation", `Unhandled command: ${unhandled}`);
  }
  return {
    execute,
    async waitForIdle() {
      await research.waitForIdle();
      await runs.waitForIdle();
    },
    close() {
      if (shutdown) return shutdown;
      closed = true;
      shutdownController.abort(new Error("The engine is shutting down."));
      shutdown = (async () => {
        // Stop admissions immediately. Both workers and commands still own runtime and storage.
        const stopped = await Promise.allSettled([
          research.close(),
          runs.close(),
          Promise.allSettled(admitted),
        ]);
        await dispose(
          [() => runtime.close(), () => db.close(), releaseLock],
          ...stopped.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          ),
        );
      })();
      return shutdown;
    },
  };
}
