import {
  jsonSchema,
  jevProfileSettingsSchema,
  type CommandInput,
  type EvaluatorRevision,
  type BankRevision,
  type FrozenJevJudge,
  type JevAnswerEvidence,
  type JevAssessmentRecord,
  type JevJudgeSelection,
  type JevProfileRevision,
  type JevProfileSettings,
  type RuntimePort,
} from "../contracts.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import { Database } from "../storage/database.js";
import { savedTarget } from "../contracts/targets.js";
import { jevTokenTotals, noJevUsage } from "../contracts/jev-usage.js";
import { judgeExcluded } from "./evidence-requirements.js";
import { UsageProjection } from "./usage-projection.js";
import { checkResearchBudget } from "./research-budget.js";
import { gradingQuestion } from "./grading-questions.js";

export class JevService {
  constructor(
    private readonly db: Database,
    private readonly runtime: RuntimePort,
    private readonly usage = new UsageProjection(
      db,
      runtime.normalizeRecordedUsage?.bind(runtime),
    ),
  ) {}
  async recover(): Promise<void> {
    for (;;) {
      const [assessment] = this.db.list("jevAssessment", {
        status: "pending",
        limit: 1,
      });
      if (!assessment) break;
      // Older writers saved the request before sending it, without an
      // admission flag. Keep any evidence of provider work as a possible call.
      const skipped =
        assessment.admitted === false ||
        (assessment.admitted === undefined &&
          assessment.request === undefined &&
          assessment.attempts === undefined &&
          assessment.response === undefined &&
          assessment.httpStatus === undefined &&
          assessment.requestId === undefined &&
          assessment.contextWindow === undefined &&
          assessment.usage === undefined &&
          assessment.usageReports === undefined);
      // Only an explicit wait checkpoint proves that the next request did
      // not start. Older pending retries may already have been dispatched.
      const waiting = assessment.retryWaiting === true;
      this.db.update("jevAssessment", {
        ...assessment,
        ...(skipped ? { admitted: false, usage: noJevUsage } : {}),
        retryWaiting: undefined,
        ...(waiting && assessment.usageReports
          ? jevTokenTotals(assessment.usageReports)
          : {
              usageReports: assessment.usageReports?.map((report) =>
                report.pending ? {} : report,
              ),
            }),
        status: "error",
        finishedAt: now(),
        reviewRequired: true,
        error: {
          code: "interrupted",
          message: skipped
            ? "Jev was interrupted before admission."
            : waiting
              ? "Jev was interrupted while waiting to retry. No further request was sent."
              : "The engine stopped before the classification response was saved. Usage is unknown; the request was not retried.",
        },
      });
    }
    for (const attempt of this.db.missingOriginalJevAssessments()) {
      const run = this.db.require("run", attempt.runId);
      if (
        !run.manifest.jevJudge ||
        judgeExcluded(
          run.manifest.evaluator.settings,
          this.db.require("result", attempt.resultId).questionId,
        )
      )
        continue;
      await this.evaluate(
        run.id,
        attempt.id,
        run.manifest.jevJudge,
        "original",
        true,
        new AbortController().signal,
        {
          code: "not_evaluated",
          message:
            "The engine stopped after sealing the answer and before Jev admission. No classification request was sent.",
        },
      );
    }
  }
  publishProfile(input: {
    bankId: string;
    name: string;
    settings: JevProfileSettings;
    activate: boolean;
  }): JevProfileRevision {
    this.db.require("bank", input.bankId);
    // Saved runs may refer to questions from an earlier revision of this bank.
    const unknown = new Set(Object.keys(input.settings.questionOverrides));
    if (unknown.size) {
      for (const revision of this.db.list("bankRevision", {
        bankId: input.bankId,
      })) {
        for (const question of revision.questions) unknown.delete(question.id);
      }
      if (unknown.size)
        throw new AppError(
          "invalid_input",
          `Unknown question IDs in Jev overrides: ${[...unknown].join(", ")}.`,
        );
    }
    return this.db.transaction(() => {
      const revisions = this.db.list("jevProfile", { bankId: input.bankId });
      const profile = this.db.insert("jevProfile", {
        id: id("jevprofile"),
        bankId: input.bankId,
        number: Math.max(0, ...revisions.map((value) => value.number)) + 1,
        name: input.name,
        settings: input.settings,
        createdAt: now(),
        digest: digest(input.settings),
      });
      if (input.activate) this.activate(input.bankId, profile.id);
      return profile;
    });
  }
  activate(bankId: string, profileRevisionId: string) {
    const bank = this.db.require("bank", bankId);
    const profile = this.db.require("jevProfile", profileRevisionId);
    if (profile.bankId !== bankId)
      throw new AppError(
        "invalid_input",
        "The Jev profile belongs to another bank.",
      );
    return this.db.update("bank", {
      ...bank,
      activeJevProfileRevisionId: profile.id,
    });
  }
  async resolve(
    bankId: string,
    selection: JevJudgeSelection,
  ): Promise<FrozenJevJudge> {
    const bank = this.db.require("bank", bankId);
    const profileId =
      selection.profileRevisionId ?? bank.activeJevProfileRevisionId;
    if (!profileId)
      throw new AppError(
        "invalid_input",
        "Publish a Jev profile for this bank before enabling Jev.",
      );
    const profile = this.db.require("jevProfile", profileId);
    if (profile.bankId !== bankId)
      throw new AppError(
        "invalid_input",
        "The Jev profile belongs to another bank.",
      );
    if (!this.runtime.classifier)
      throw new AppError(
        "unavailable",
        "No classification judge is configured.",
      );
    return {
      profile,
      model: selection.model,
      connection: await this.runtime.classifier.resolveConnection(
        selection.connectionId,
      ),
    };
  }
  private evidence(
    runId: string,
    attemptId: string,
    basis?: { evaluator: EvaluatorRevision; referenceBank?: BankRevision },
  ): JevAnswerEvidence {
    const run = this.db.require("run", runId);
    const attempt = this.db.require("attempt", attemptId);
    if (
      attempt.runId !== runId ||
      attempt.status !== "completed" ||
      !attempt.output ||
      !attempt.finishedAt
    )
      throw new AppError(
        "evidence_unavailable",
        "Jev requires a completed attempt from this Run.",
      );
    if (!this.db.verifyAttemptEvidence(attempt))
      throw new AppError(
        "evidence_integrity",
        "The sealed attempt evidence hash does not match.",
      );
    const result = this.db.require("result", attempt.resultId);
    const question = gradingQuestion(
      run,
      result.questionId,
      basis?.referenceBank,
    );
    const { expected, ...publicQuestion } = question;
    const settings = (basis?.evaluator ?? run.manifest.evaluator).settings;
    const { questionOverrides, ...base } = settings;
    const effective = { ...base, ...questionOverrides[question.id] };
    if (judgeExcluded(settings, question.id))
      throw new AppError(
        "invalid_input",
        `Question ${question.id} is excluded from Jev grading. ${effective.referenceNote ?? "The answer key needs review."}`,
      );
    const {
      code: _code,
      calibrationExamples: _calibrationExamples,
      ...referenceCriteria
    } = effective;
    return {
      schemaVersion: 2,
      runId,
      resultId: result.id,
      attemptId,
      repetition: result.repetition,
      question: publicQuestion,
      expected,
      finalAnswer: attempt.output.answer,
      referenceCriteria: jsonSchema.parse({
        ...referenceCriteria,
        customEvaluation: effective.mode === "custom",
      }),
    };
  }
  async preview(
    input: CommandInput<"jev.preview">,
    signal: AbortSignal,
  ): Promise<JevAssessmentRecord> {
    const hash = digest(input);
    const key = input.idempotencyKey
      ? `jev:${input.idempotencyKey}`
      : undefined;
    if (key) {
      const existing = this.db.idempotent(key, hash, input);
      if (existing) return this.db.require("jevAssessment", existing.id);
    }
    const run = this.db.require("run", input.runId);
    const configuration = input.configuration
      ? await this.resolve(run.manifest.bank.bankId, {
          ...input.configuration,
          model: input.configuration.model ?? "jev-1.13.0",
        })
      : run.manifest.jevJudge;
    if (!configuration)
      throw new AppError(
        "invalid_input",
        "Select a Jev connection and profile for this saved Run.",
      );
    return this.evaluate(
      input.runId,
      input.attemptId,
      configuration,
      "rejudge",
      false,
      signal,
      undefined,
      key ? { key, hash } : undefined,
    );
  }
  publish(assessmentId: string): JevAssessmentRecord {
    const record = this.db.require("jevAssessment", assessmentId);
    if (record.status === "pending")
      throw new AppError(
        "invalid_state",
        "Wait for the classification request to finish before publishing.",
      );
    if (record.published) return record;
    return this.db.update("jevAssessment", { ...record, published: true });
  }
  async evaluate(
    runId: string,
    attemptId: string,
    configuration: FrozenJevJudge,
    kind: "original" | "rejudge",
    published: boolean,
    signal: AbortSignal,
    admissionError?: { code: string; message: string },
    idempotency?: { key: string; hash: string },
    basis?: { evaluator: EvaluatorRevision; referenceBank?: BankRevision },
    onCreated?: (assessmentId: string) => void,
  ): Promise<JevAssessmentRecord> {
    const evidence = this.evidence(runId, attemptId, basis);
    const override =
      configuration.profile.settings.questionOverrides[evidence.question.id];
    const criteria = jevProfileSettingsSchema.parse({
      ...configuration.profile.settings,
      ...override,
      checks: Object.fromEntries(
        Object.entries(configuration.profile.settings.checks).map(
          ([key, check]) => {
            const replacement =
              override?.checks?.[
                key as keyof typeof configuration.profile.settings.checks
              ];
            return [
              key,
              {
                ...check,
                ...replacement,
                criteria: { ...check.criteria, ...replacement?.criteria },
              },
            ];
          },
        ),
      ),
      questionOverrides: {},
    });
    const run = this.db.require("run", runId);
    const created = this.db.transaction(() => {
      if (idempotency) {
        const found = this.db.idempotent(idempotency.key, idempotency.hash);
        if (found)
          return {
            record: this.db.require("jevAssessment", found.id),
            exists: true,
          };
      }
      const record = this.db.insert("jevAssessment", {
        id: id("jevassessment"),
        runId,
        resultId: evidence.resultId,
        attemptId,
        createdAt: now(),
        kind,
        status: "pending",
        admitted: false,
        published,
        configuration,
        configurationHash: digest(configuration),
        evidenceHash: digest(evidence),
        attemptEvidenceHash: this.db.require("attempt", attemptId)
          .evidenceHash!,
        bankRevisionId: basis?.referenceBank?.id ?? run.manifest.bank.id,
        evaluatorRevisionId: basis?.evaluator.id ?? run.manifest.evaluator.id,
        evidence,
        criteria,
      });
      onCreated?.(record.id);
      if (idempotency)
        this.db.remember(
          idempotency.key,
          idempotency.hash,
          "jevAssessment",
          record.id,
        );
      return { record, exists: false };
    });
    if (created.exists) return created.record;
    let record = created.record;
    this.db.append({
      runId,
      attemptId,
      type: "jev.started",
      message: "Jev classification started.",
      data: { assessmentId: record.id },
    });
    try {
      if (admissionError)
        throw new AppError(admissionError.code, admissionError.message);
      if (signal.aborted)
        throw new AppError(
          "interrupted",
          "Jev was interrupted before admission.",
        );
      if (!this.runtime.classifier)
        throw new AppError(
          "unavailable",
          "No classification judge is configured.",
        );
      const parent =
        kind === "original" && run.researchSessionId
          ? this.db.researchBudget(run.researchSessionId)
          : undefined;
      const timeoutMs = parent
        ? Math.max(
            1,
            Math.min(
              run.manifest.limits.timeoutMs,
              Date.parse(parent.createdAt) +
                parent.configuration.maxDurationMs -
                Date.now(),
            ),
          )
        : run.manifest.limits.timeoutMs;
      const target = savedTarget(run.manifest);
      const checkBudget = () => {
        if (!parent) return;
        const reason = checkResearchBudget(
          this.db,
          this.usage,
          parent,
          0,
          run.id,
        );
        if (reason) throw new AppError("budget_exhausted", reason);
      };
      const result = await this.runtime.classifier.evaluate({
        configuration,
        criteria,
        evidence,
        redactionConnectionIds:
          target.kind === "managed"
            ? target.agent.connections.map(
                (connection) => connection.connectionId,
              )
            : [],
        timeoutMs,
        signal,
        onRequest: (request) => {
          checkBudget();
          record = this.db.update("jevAssessment", {
            ...record,
            request: jsonSchema.parse(request),
            admitted: true,
            contextWindow: "standard",
          });
        },
        onRetry: (progress) => {
          record = this.db.update("jevAssessment", {
            ...record,
            ...progress,
            retryWaiting: true,
          });
        },
        beforeRetry: (contextWindow) => {
          checkBudget();
          record = this.db.update("jevAssessment", {
            ...record,
            contextWindow,
            retryWaiting: undefined,
            usageReports: [...(record.usageReports ?? []), { pending: true }],
          });
        },
      });
      const reviewRequired =
        result.checks.answer.confidence < criteria.confidenceThreshold ||
        result.checks.answer.choice === "insufficient_evidence";
      record = this.db.update("jevAssessment", {
        ...record,
        ...result,
        admitted: true,
        retryWaiting: undefined,
        usageReports: result.usageReports,
        status: "completed",
        finishedAt: now(),
        reviewRequired,
      });
    } catch (error) {
      const detail =
        typeof error === "object" && error !== null
          ? (error as Record<string, unknown>)
          : {};
      const provenance: Partial<JevAssessmentRecord> = {
        retryWaiting: undefined,
        usageReports: undefined,
      };
      for (const field of ["request", "response", "attempts"] as const)
        if (detail[field] !== undefined) {
          const parsed = jsonSchema.safeParse(detail[field]);
          if (parsed.success) provenance[field] = parsed.data;
        }
      if (
        detail.contextWindow === "standard" ||
        detail.contextWindow === "long"
      )
        provenance.contextWindow = detail.contextWindow;
      if (typeof detail.requestId === "string")
        provenance.requestId = detail.requestId;
      if (typeof detail.httpStatus === "number")
        provenance.httpStatus = detail.httpStatus;
      if (detail.usage)
        provenance.usage = detail.usage as JevAssessmentRecord["usage"];
      if (detail.pricing)
        provenance.pricing = detail.pricing as JevAssessmentRecord["pricing"];
      if (Array.isArray(detail.usageReports))
        provenance.usageReports =
          detail.usageReports as JevAssessmentRecord["usageReports"];
      if (provenance.usage || provenance.usageReports?.length)
        provenance.admitted = true;
      else if (!record.admitted) provenance.usage = noJevUsage;
      record = this.db.update("jevAssessment", {
        ...record,
        ...provenance,
        status: "error",
        finishedAt: now(),
        reviewRequired: true,
        error: {
          code: typeof detail.code === "string" ? detail.code : "judge_error",
          message: errorMessage(error),
        },
      });
    }
    this.db.append({
      runId,
      attemptId,
      type: "jev.completed",
      message:
        record.status === "error"
          ? "Jev classification is unavailable."
          : "Jev classification saved.",
      data: { assessmentId: record.id, status: record.status },
    });
    return record;
  }
}
