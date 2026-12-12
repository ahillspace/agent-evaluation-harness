import { isDeepStrictEqual } from "node:util";
import type {
  AssessmentPass,
  BankFinding,
  BankRevision,
  CommandInput,
  CommandResultMap,
  Question,
  ResultRecord,
} from "../contracts.js";
import { replaceExpectedAnswer } from "../contracts/replace-expected-answer.js";
import { sameQuestionTask } from "../contracts/question-task.js";
import { Database } from "../storage/database.js";
import {
  AssessmentPassService,
  originalDeterministicId,
} from "./assessment-passes.js";
import { validateCorrectedQuestion } from "./grading-questions.js";
import { CatalogService } from "./catalog.js";
import { AppError } from "../domain/errors.js";
import { id, now } from "../domain/identity.js";

type Report = CommandInput<"banks.report-finding">;
type Decision = CommandInput<"banks.resolve-finding">;
type Publication = { bankRevisionId: string } | { evaluatorRevisionId: string };

function matchesResult(
  result: ResultRecord,
  runId: string,
  { questionId, attemptId }: Pick<Report, "questionId" | "attemptId">,
) {
  return (
    result.runId === runId &&
    result.questionId === questionId &&
    (!attemptId || result.attemptIds.includes(attemptId))
  );
}

function matchesPass(
  pass: AssessmentPass,
  runId: string,
  bankRevisionId: string,
  resultId: string,
) {
  return (
    pass.runId === runId &&
    pass.basis.bankRevisionId === bankRevisionId &&
    pass.judgments.some((j) => j.resultId === resultId)
  );
}

export class BankFindingService {
  constructor(
    private readonly db: Database,
    private readonly catalog: CatalogService,
    private readonly passes: AssessmentPassService,
  ) {}
  list(bankId: string): BankFinding[] {
    this.db.require("bank", bankId);
    return this.db.list("bankFinding", { bankId }).map((finding) => {
      const { runId, passId, bankRevisionId } = finding;
      if (!runId || (finding.resultId && passId)) return finding;
      // Older reports allowed a Run without a specific result or score.
      // Resolve only links supported by that Run, never its current selection.
      const run = this.db.get("run", runId);
      if (!run || run.manifest.bank.bankId !== bankId) return finding;
      const result = finding.resultId
        ? this.db.get("result", finding.resultId)
        : this.uniqueResult(runId, finding.questionId);
      if (!result || !matchesResult(result, runId, finding)) return finding;
      const original = originalDeterministicId(runId);
      if (passId && passId !== original) {
        const pass = this.db.get("assessmentPass", passId);
        if (!pass || !matchesPass(pass, runId, bankRevisionId, result.id))
          return finding;
      } else if (run.manifest.bank.id !== bankRevisionId) return finding;
      return { ...finding, resultId: result.id, passId: passId ?? original };
    });
  }
  private uniqueResult(runId: string, questionId: string) {
    const matches = this.db
      .list("result", { runId })
      .filter((result) => result.questionId === questionId);
    return matches.length === 1 ? matches[0] : undefined;
  }
  report(input: Report): BankFinding {
    // A live assessment snapshot and its finding must be saved together.
    return this.db.transaction(() => this.insertReport(input));
  }

  private insertReport(input: Report): BankFinding {
    const bank = this.db.require("bankRevision", input.bankRevisionId);
    if (
      bank.bankId !== input.bankId ||
      !bank.questions.some((q) => q.id === input.questionId)
    )
      throw new AppError(
        "invalid_input",
        "The question does not belong to this bank revision.",
      );
    let resultId = input.resultId;
    let passId = input.passId;
    if (input.runId) {
      const run = this.db.require("run", input.runId);
      const result = resultId
        ? this.db.require("result", resultId)
        : this.uniqueResult(run.id, input.questionId);
      if (!result || !matchesResult(result, run.id, input))
        throw new AppError(
          "invalid_input",
          "Select one result for this question in the evidence run. If you specify an attempt, it must belong to that result.",
        );
      resultId = result.id;
      const pass = this.passes.snapshot(
        run.id,
        passId ?? originalDeterministicId(run.id),
        "finding",
      );
      if (
        run.manifest.bank.bankId !== input.bankId ||
        !matchesPass(pass, run.id, bank.id, result.id)
      )
        throw new AppError(
          "invalid_input",
          "The evidence does not match this run, result, attempt, and reference revision.",
        );
      passId = pass.id;
    } else if (resultId || passId || input.attemptId) {
      throw new AppError(
        "invalid_input",
        "Specify the evidence run for this result, attempt or assessment.",
      );
    }
    return this.db.insert("bankFinding", {
      ...input,
      ...(resultId ? { resultId } : {}),
      ...(passId ? { passId } : {}),
      note: input.note ?? "",
      id: id("finding"),
      createdAt: now(),
      status: "open",
    });
  }

  private requireOpen(findingId: string): BankFinding {
    const finding = this.db.require("bankFinding", findingId);
    if (finding.status !== "open")
      throw new AppError(
        "invalid_state",
        "This finding already has a recorded decision.",
      );
    return finding;
  }

  private record(input: Decision, publication?: Publication): BankFinding {
    // Calibration can yield to another decision. Recheck inside the publication transaction.
    const finding = this.requireOpen(input.findingId);
    return this.db.update("bankFinding", {
      ...finding,
      status: input.status,
      resolution: {
        note: input.note ?? "",
        reviewer: input.reviewer ?? "Local reviewer",
        createdAt: now(),
        ...publication,
      },
    });
  }

  private reviewedQuestion(
    finding: BankFinding,
    latest: BankRevision,
    reviewedId: string,
  ): Question {
    const byId = (q: Question) => q.id === finding.questionId;
    const current = latest.questions.find(byId);
    const source = this.db
      .require("bankRevision", finding.bankRevisionId)
      .questions.find(byId);
    if (!source || !current || !sameQuestionTask(source, current))
      throw new AppError(
        "conflict",
        "The original question was removed or changed. Review the current task separately.",
      );
    const revision = this.db.require("bankRevision", reviewedId);
    const reviewed = revision.questions.find(byId);
    if (
      revision.bankId !== latest.bankId ||
      !reviewed ||
      !isDeepStrictEqual(reviewed, current)
    )
      throw new AppError(
        "conflict",
        "This question changed since review. Refresh the bank and review the latest reference before publishing.",
      );
    return current;
  }

  async resolve(
    input: Decision,
  ): Promise<CommandResultMap["banks.resolve-finding"]> {
    if (input.expected !== undefined && input.exclude)
      throw new AppError(
        "invalid_input",
        "Publish a reference correction or an exclusion in one decision, not both.",
      );
    if (
      input.status === "dismissed" ||
      (input.expected === undefined && !input.exclude)
    )
      return { finding: this.record(input) };

    const finding = this.requireOpen(input.findingId);
    const bank = this.db.require("bank", finding.bankId);
    const revision = this.db.require("bankRevision", bank.latestRevisionId);
    const question = this.reviewedQuestion(
      finding,
      revision,
      input.reviewedBankRevisionId ?? finding.bankRevisionId,
    );
    if (input.expected !== undefined) {
      const corrected = replaceExpectedAnswer(question, input.expected);
      const bankRevision = await this.catalog.reviseBank(
        {
          bankId: bank.id,
          baseRevisionId: revision.id,
          name: revision.name,
          questions: revision.questions.map((q) =>
            q === question ? corrected : q,
          ),
        },
        (published) => {
          const updated = published.questions.find((q) => q.id === question.id);
          if (
            !updated ||
            !isDeepStrictEqual(updated.answerFormat, question.answerFormat)
          )
            throw new AppError(
              "invalid_input",
              "Keep the current answer format when correcting a reference. To change the format, edit the question separately.",
            );
          if (finding.runId) {
            const run = this.db.require("run", finding.runId);
            const original = run.manifest.bank.questions.find(
              (q) => q.id === question.id,
            );
            validateCorrectedQuestion(run, original, updated);
          }
          this.record(input, { bankRevisionId: published.id });
        },
      );
      return {
        finding: this.db.require("bankFinding", finding.id),
        bankRevision,
      };
    }

    const { settings } = this.db.require(
      "evaluator",
      bank.activeEvaluatorRevisionId,
    );
    const evaluator = await this.catalog.publishSettings(
      {
        bankId: bank.id,
        activeEvaluatorRevisionId: bank.activeEvaluatorRevisionId,
        name: `Reference review: ${finding.questionId}`,
        settings: {
          ...settings,
          questionOverrides: {
            ...settings.questionOverrides,
            [finding.questionId]: {
              ...settings.questionOverrides[finding.questionId],
              referenceDisposition: "needs_review",
              referenceNote: input.note?.trim() || finding.title,
            },
          },
        },
      },
      (published) => {
        const overrides = published.settings.questionOverrides;
        if (
          !Object.hasOwn(overrides, finding.questionId) ||
          overrides[finding.questionId]?.referenceDisposition !== "needs_review"
        )
          throw new AppError(
            "invalid_state",
            "The evaluator did not retain the requested question exclusion.",
          );
        this.record(input, { evaluatorRevisionId: published.id });
      },
    );
    return { finding: this.db.require("bankFinding", finding.id), evaluator };
  }
}
