import { CostTotal } from "../contracts/cost.js";
import type { RunPerformance, UsageReport } from "../contracts.js";
import type { RunEvidence } from "./runs.js";
import { savedTarget } from "../contracts/targets.js";
import { Database, type RunListing } from "../storage/database.js";

import {
  researcherUsage,
  type UsageIncrement,
} from "../domain/research-usage.js";

type PerformanceReport = Omit<UsageReport, "usage"> & {
  usage?: UsageIncrement;
};
export function aggregateUsage(reports: PerformanceReport[]) {
  const field = (
    key: "inputTokens" | "outputTokens" | "cachedInputTokens" | "costUsd",
  ) => {
    const charges = key === "costUsd" ? new CostTotal() : undefined;
    let total = 0,
      reported = 0,
      missing = 0,
      pending = 0;
    for (const report of reports) {
      const value = report.usage?.[key];
      if (
        value instanceof CostTotal
          ? !value.known
          : typeof value !== "number" || !Number.isFinite(value) || value < 0
      ) {
        if (report.pending) pending++;
        else missing++;
        continue;
      }
      if (charges) charges.add(value);
      else if (typeof value === "number") total += value;
      reported++;
    }
    const subtotal = charges ? (charges.value() ?? null) : total;
    return {
      value: reported || reports.length === 0 ? subtotal : null,
      coverage: { reported, missing, pending },
    };
  };
  const input = field("inputTokens"),
    output = field("outputTokens"),
    cached = field("cachedInputTokens"),
    cost = field("costUsd");
  return {
    inputTokens: input.value,
    outputTokens: output.value,
    cachedInputTokens: cached.value,
    costUsd: cost.value,
    reporting: {
      inputTokens: input.coverage,
      outputTokens: output.coverage,
      cachedInputTokens: cached.coverage,
      costUsd: cost.coverage,
    },
  };
}
export function runPerformance(
  db: Database,
  { run, results, attempts, jevAssessments }: RunEvidence<RunListing>,
): RunPerformance {
  const runId = run.id;
  const invoked = attempts.filter((a) => !a.notDispatched);
  const latencies = attempts
    .filter((a) => a.status === "completed" && a.finishedAt)
    .map((a) => Date.parse(a.finishedAt!) - Date.parse(a.startedAt));
  const afterStartup = attempts.flatMap((a) => a.answerAfterStartupMs ?? []);
  const start = attempts.length
    ? attempts.reduce(
        (first, a) => Math.min(first, Date.parse(a.startedAt)),
        Infinity,
      )
    : null;
  const settled = [
    "completed",
    "failed",
    "cancelled",
    "paused",
    "halted",
    "interrupted",
  ].includes(run.status);
  const end = settled ? Date.parse(run.updatedAt) : Date.now();
  const target = savedTarget(run.manifest);
  const { turns, toolCalls } = db.eventCounts(
    runId,
    target.kind === "managed" ? target.agent.harness : undefined,
  );
  const parent = run.researchSessionId
    ? db.researchUsage(run.researchSessionId)
    : undefined;
  const researchReports: PerformanceReport[] = [];
  const research = parent
    ? researcherUsage(parent.harness, parent.turns)
    : undefined;
  for (const [index, turn] of (parent?.turns ?? []).entries()) {
    if (turn.runId === runId)
      researchReports.push({ usage: research?.increments[index] });
    else if (turn.runId === null) researchReports.push({});
  }
  if (parent?.pending && parent.currentRunId === runId)
    researchReports.push({ pending: true });
  // Older interruption counts have no trustworthy owner after a child switch.
  const unknownOwner = (parent?.interruptedTurns ?? 0) > 0;
  if (unknownOwner) researchReports.push({});
  const originalJudges = db.originalJudgeUsage(runId);
  const jev = jevAssessments.filter((a) => a.admitted !== false);
  const llm = [
    ...new Map(
      db.passJudgeUsage(runId).map((report) => [report.judgmentId, report]),
    ).values(),
  ];
  const judgeUsage = [
    ...originalJudges,
    ...jev.flatMap((a) =>
      a.usageReports?.length
        ? a.usageReports
        : [{ usage: a.usage, pending: a.status === "pending" }],
    ),
    ...llm,
  ];
  return {
    durationMs: start === null ? null : Math.max(0, end - start),
    answerAfterStartupMs: {
      average: afterStartup.length
        ? afterStartup.reduce((a, b) => a + b, 0) / afterStartup.length
        : null,
      maximum: afterStartup.length
        ? afterStartup.reduce((a, b) => Math.max(a, b))
        : null,
      measured: afterStartup.length,
    },
    answerLatencyMs: {
      average: latencies.length
        ? latencies.reduce((a, b) => a + b, 0) / latencies.length
        : null,
      minimum: latencies.length
        ? latencies.reduce((a, b) => Math.min(a, b))
        : null,
      maximum: latencies.length
        ? latencies.reduce((a, b) => Math.max(a, b))
        : null,
    },
    attempts: invoked.length,
    retries: invoked.length - new Set(invoked.map((a) => a.resultId)).size,
    answered: results.filter((r) => r.status === "completed").length,
    failures: results.filter((r) => r.status === "failed").length,
    target: {
      ...aggregateUsage(
        invoked.map((a) => ({
          usage: a.usage,
          pending: a.status === "running",
        })),
      ),
      turns: turns || null,
      toolCalls: toolCalls || null,
    },
    researcher: {
      ...aggregateUsage(researchReports),
      turns:
        unknownOwner || parent?.turns.some((turn) => turn.runId === null)
          ? null
          : researchReports.length,
    },
    judge: {
      ...aggregateUsage(judgeUsage),
      calls: originalJudges.length + jev.length + llm.length,
    },
  };
}
