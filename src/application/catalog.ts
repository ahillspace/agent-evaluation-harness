import { fitsJsonDepth, sqliteJsonDepth } from "../contracts/json.js";
import { savedTarget } from "../contracts/targets.js";
import { savedJudge } from "./llm-judge.js";
import {
  evaluatorSettingsSchema,
  type Bank,
  type BankRevision,
  type Blueprint,
  type EvaluatorDraft,
  type EvaluatorRevision,
  type EvaluatorSettings,
  type Question,
} from "../contracts.js";
import { AppError } from "../domain/errors.js";
import { digest, id, now } from "../domain/identity.js";
import { Database } from "../storage/database.js";
import { changedQuestionExclusions } from "../contracts/question-task.js";
import {
  defaultPublicFormat,
  deriveAnswerFormat,
  referenceAnswerValue,
} from "../contracts/answer-format.js";
import { validateEvaluationFormat } from "../evaluation/submission-format.js";
import { calibrateSettings, validateEvaluator } from "./calibration.js";

export function readEvaluatorDraft(
  db: Database,
  draftId: string,
  expectedVersion?: number,
): EvaluatorDraft {
  const draft = db.require("evaluatorDraft", draftId);
  if (expectedVersion !== undefined && expectedVersion !== (draft.version ?? 0))
    throw new AppError(
      "conflict",
      "The evaluator draft changed. Copy your edits before reopening the saved draft.",
    );
  return draft;
}

async function publicationCalibration(
  reference: BankRevision,
  settings: EvaluatorSettings,
) {
  const calibration = await calibrateSettings(reference, settings);
  if (calibration.passed !== calibration.total)
    throw new AppError(
      "calibration_failed",
      "Evaluator publication failed calibration. Review the failed examples before publishing.",
    );
  return calibration;
}

// A run stores the complete bank inside run -> manifest -> bank -> questions -> question.
export function validateReferenceDepth(questions: Question[]): void {
  const limit = sqliteJsonDepth - 5;
  for (const question of questions) {
    if (!fitsJsonDepth(question.expected, limit))
      throw new AppError(
        "invalid_input",
        `Question ${question.id} exceeds the reference nesting limit of ${limit} levels. Simplify the expected answer and publish a new revision before launching.`,
      );
  }
}

export class CatalogService {
  constructor(private readonly db: Database) {}
  private checkQuestions(questions: Question[]): void {
    validateReferenceDepth(questions);
    if (new Set(questions.map((q) => q.id)).size !== questions.length)
      throw new AppError(
        "invalid_input",
        "Question IDs must be unique within a bank.",
      );
  }
  async createBank(input: {
    name: string;
    questions: Question[];
    evaluator?: EvaluatorSettings;
  }): Promise<BankRevision> {
    this.checkQuestions(input.questions);
    const bankId = id("bank");
    const revision = this.makeRevision(bankId, 1, input.name, input.questions);
    const settings = input.evaluator ?? evaluatorSettingsSchema.parse({});
    const calibration = await publicationCalibration(revision, settings);
    return this.db.transaction(() => {
      const evaluator = this.db.insert(
        "evaluator",
        {
          id: id("evaluator"),
          bankId,
          number: 1,
          createdAt: now(),
          name: "Default evaluator",
          settings,
          digest: digest(settings),
          calibration,
        },
        true,
      );
      this.db.insert("bankRevision", revision, true);
      this.db.insert("bank", {
        id: bankId,
        name: input.name,
        createdAt: now(),
        latestRevisionId: revision.id,
        activeEvaluatorRevisionId: evaluator.id,
      });
      return revision;
    });
  }
  private makeRevision(
    bankId: string,
    number: number,
    name: string,
    questions: Question[],
  ): BankRevision {
    const publishedQuestions = questions.map((question) => {
      try {
        const derived = deriveAnswerFormat(question.expected);
        if (
          question.answerFormat &&
          derived?.type === "table" &&
          (question.answerFormat.type !== "table" ||
            question.answerFormat.columns.length !== derived.columns.length ||
            question.answerFormat.columns.some((column, index) => {
              const reference = derived.columns[index]!;
              return (
                column.name !== reference.name ||
                column.type !== reference.type ||
                (reference.nullable && !column.nullable)
              );
            }))
        )
          throw new AppError(
            "invalid_input",
            `Question ${question.id} has a public answer format that conflicts with its reference columns. Update both declarations before publishing.`,
          );
        const answerFormat =
          question.answerFormat ?? defaultPublicFormat(derived);
        if (!answerFormat) return question;
        // A stored format may have been derived at publication. Check the same
        // representable numeric values each time, preserving private spelling.
        const typedNumbers =
          derived?.type === "table" ||
          (derived?.type === "scalar" &&
            (derived.valueType === "integer" ||
              derived.valueType === "decimal"));
        if (
          validateEvaluationFormat(
            answerFormat,
            referenceAnswerValue(question.expected),
            { representationPolicy: typedNumbers ? "compatible" : "strict" },
          )
        )
          throw new AppError(
            "invalid_input",
            `Question ${question.id} has a public answer format incompatible with its reference answer.`,
          );
        return { ...question, answerFormat };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(
          "invalid_input",
          `Question ${question.id} has invalid table column metadata. Declare unique column names and supported types before publication.`,
        );
      }
    });
    return {
      id: id("bankrev"),
      bankId,
      number,
      createdAt: now(),
      name,
      questions: publishedQuestions,
      digest: digest(publishedQuestions),
    };
  }
  async reviseBank(
    input: {
      bankId: string;
      baseRevisionId?: string;
      retainExclusionsForEvaluatorId?: string;
      name: string;
      questions: Question[];
    },
    onPublish?: (revision: BankRevision) => void,
  ): Promise<BankRevision> {
    this.checkQuestions(input.questions);
    const captured = this.db.require("bank", input.bankId);
    if (
      input.baseRevisionId !== undefined &&
      input.baseRevisionId !== captured.latestRevisionId
    )
      throw new AppError(
        "conflict",
        "A newer bank revision was published while you were editing. Copy your changes before reopening the latest revision.",
      );
    const evaluator = this.db.require(
      "evaluator",
      captured.activeEvaluatorRevisionId,
    );
    await validateEvaluator(input, evaluator.settings);
    return this.db.transaction(() => {
      const bank = this.requireUnchangedBank(captured);
      const previous = this.db.require("bankRevision", bank.latestRevisionId);
      const revision = this.makeRevision(
        bank.id,
        previous.number + 1,
        input.name,
        input.questions,
      );
      if (input.retainExclusionsForEvaluatorId !== undefined) {
        if (
          !input.baseRevisionId ||
          input.retainExclusionsForEvaluatorId !== evaluator.id
        )
          throw new AppError(
            "conflict",
            "Review exclusions against the latest bank revision and active evaluator before retaining them.",
          );
      } else {
        const exclusions = changedQuestionExclusions(
          previous.questions,
          revision.questions,
          evaluator.settings,
        );
        if (exclusions.length)
          throw new AppError(
            "conflict",
            `Changed questions would remain excluded from accuracy. ${exclusions.join("\n")}\nReview the evaluator or supply baseRevisionId ${previous.id} and retainExclusionsForEvaluatorId ${evaluator.id} to keep these exclusions.`,
          );
      }
      this.db.insert("bankRevision", revision, true);
      this.db.update("bank", {
        ...bank,
        name: input.name,
        latestRevisionId: revision.id,
      });
      onPublish?.(revision);
      return revision;
    });
  }
  saveDraft(input: {
    bankId: string;
    draftId?: string;
    expectedVersion?: number;
    name: string;
    settings: EvaluatorSettings;
  }): EvaluatorDraft {
    this.db.require("bank", input.bankId);
    const saveOrder = this.db.latestDraftOrder(input.bankId) + 1;
    if (input.draftId) {
      const existing = readEvaluatorDraft(
        this.db,
        input.draftId,
        input.expectedVersion,
      );
      if (existing.bankId !== input.bankId)
        throw new AppError(
          "invalid_input",
          "The draft belongs to a different bank.",
        );
      return this.db.update("evaluatorDraft", {
        ...existing,
        version: (existing.version ?? 0) + 1,
        publishedRevisionId: undefined,
        name: input.name,
        settings: input.settings,
        saveOrder,
        updatedAt: now(),
      });
    }
    if (input.expectedVersion !== undefined)
      throw new AppError(
        "invalid_input",
        "A draft version requires a draft ID.",
      );
    return this.db.insert("evaluatorDraft", {
      id: id("draft"),
      version: 1,
      bankId: input.bankId,
      name: input.name,
      settings: input.settings,
      createdAt: now(),
      saveOrder,
      updatedAt: now(),
    });
  }
  async publishDraft(
    draftId: string,
    activate: boolean,
    expectedVersion?: number,
  ): Promise<EvaluatorRevision> {
    const draft = readEvaluatorDraft(this.db, draftId, expectedVersion);
    return this.publishSettings(
      draft,
      (revision) => {
        const current = readEvaluatorDraft(
          this.db,
          draftId,
          draft.version ?? 0,
        );
        this.db.update("evaluatorDraft", {
          ...current,
          publishedRevisionId: revision.id,
          version: (current.version ?? 0) + 1,
        });
      },
      activate,
    );
  }
  async publishSettings(
    input: {
      bankId: string;
      name: string;
      settings: EvaluatorSettings;
      activeEvaluatorRevisionId?: string;
    },
    onPublish: (revision: EvaluatorRevision) => void,
    activate = true,
  ): Promise<EvaluatorRevision> {
    const settings = evaluatorSettingsSchema.parse(input.settings);
    const captured = this.db.require("bank", input.bankId);
    const reference = this.db.require(
      "bankRevision",
      captured.latestRevisionId,
    );
    const expectedActive =
      input.activeEvaluatorRevisionId ??
      (activate ? captured.activeEvaluatorRevisionId : undefined);
    const calibration = await publicationCalibration(reference, settings);
    return this.db.transaction(() => {
      const bank = this.db.require("bank", input.bankId);
      if (
        bank.latestRevisionId !== reference.id ||
        (expectedActive !== undefined &&
          expectedActive !== bank.activeEvaluatorRevisionId)
      )
        throw new AppError(
          "conflict",
          "The bank or active evaluator changed during calibration. Run publication again against the latest revision.",
        );
      const revisions = this.db.list("evaluator", { bankId: bank.id });
      const revision = this.db.insert(
        "evaluator",
        {
          id: id("evaluator"),
          bankId: bank.id,
          number: Math.max(0, ...revisions.map((r) => r.number)) + 1,
          createdAt: now(),
          name: input.name,
          settings,
          digest: digest(settings),
          calibration,
        },
        true,
      );
      if (activate) this.setActive(bank, revision);
      onPublish(revision);
      return revision;
    });
  }
  async activate(bankId: string, evaluatorRevisionId: string): Promise<Bank> {
    const bank = this.db.require("bank", bankId);
    const evaluator = this.db.require("evaluator", evaluatorRevisionId);
    if (evaluator.bankId !== bankId)
      throw new AppError(
        "invalid_input",
        "The evaluator belongs to a different bank.",
      );
    await validateEvaluator(
      this.db.require("bankRevision", bank.latestRevisionId),
      evaluator.settings,
    );
    return this.db.transaction(() =>
      this.setActive(this.requireUnchangedBank(bank), evaluator),
    );
  }
  private requireUnchangedBank(captured: Bank): Bank {
    const current = this.db.require("bank", captured.id);
    if (
      current.latestRevisionId !== captured.latestRevisionId ||
      current.activeEvaluatorRevisionId !== captured.activeEvaluatorRevisionId
    )
      throw new AppError(
        "conflict",
        "The bank or active evaluator changed during validation. Review the latest revision and try again.",
      );
    return current;
  }
  private setActive(bank: Bank, evaluator: EvaluatorRevision): Bank {
    this.db.append({
      type: "evaluator.activated",
      message: `Activated evaluator revision ${evaluator.number}.`,
      data: { bankId: bank.id, evaluatorRevisionId: evaluator.id },
    });
    return this.db.update("bank", {
      ...bank,
      activeEvaluatorRevisionId: evaluator.id,
    });
  }
  saveBlueprint(name: string, runId: string): Blueprint {
    const run = this.db.require("run", runId);
    return this.db.insert("blueprint", {
      id: id("blueprint"),
      name,
      createdAt: now(),
      target: savedTarget(run.manifest),
      sourceRunId: run.id,
      repetitions: run.manifest.repetitions,
      limits: run.manifest.limits,
      judge: savedJudge(run.manifest.judge),
      ...(run.manifest.jevJudge ? { jevJudge: run.manifest.jevJudge } : {}),
    });
  }
}
