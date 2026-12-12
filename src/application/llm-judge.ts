import { separateJudgePrompt } from "../contracts/answer-only-judge.js";
import {
  jsonSchema,
  judgeVerdictSchema,
  publicQuestionSchema,
  type Assessment,
  type JudgeConfig,
  type PassJudgment,
  type Question,
  type RunRecord,
  type RuntimePort,
  type TargetOutput,
} from "../contracts.js";
import { savedTarget } from "../contracts/targets.js";
import { modelOnlyAgent } from "../contracts/model-settings.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { classifyExecutionFailure } from "../domain/execution-retry.js";
import type { Database } from "../storage/database.js";
import { validateJudgeEvidence } from "./evidence-requirements.js";

/** Keep replay inputs and historical records intact when publishing a new configuration. */
export function savedJudge({ agent, ...settings }: JudgeConfig): JudgeConfig {
  return settings.enabled ? { ...settings, agent } : settings;
}

export async function resolveJudge(
  runtime: RuntimePort,
  judge: JudgeConfig,
): Promise<JudgeConfig> {
  if (!judge.enabled) return savedJudge(judge);
  const { agent } = judge;
  if (!agent)
    throw new AppError("invalid_input", "Select an LLM judge configuration.");
  // Normalize after request hashing so replay keys keep their original meaning.
  const modelOnly = modelOnlyAgent(agent);
  modelOnly.systemPrompt = separateJudgePrompt(judge) ?? judge.instructions;
  return {
    ...judge,
    agent: await runtime.resolveAgent(modelOnly),
  };
}

export function judgeObservationLevel(
  run: RunRecord,
  scope: TargetOutput["evidenceScope"],
) {
  return (
    scope ??
    (savedTarget(run.manifest).kind === "external"
      ? "answer-only"
      : "internal-activity")
  );
}

export function judgeRequest(
  run: RunRecord,
  configuration: JudgeConfig,
  { expected, ...question }: Question,
  output: TargetOutput,
) {
  const observationLevel = judgeObservationLevel(run, output.evidenceScope);
  validateJudgeEvidence(configuration, observationLevel);
  return {
    observationLevel,
    configuration,
    question: publicQuestionSchema.parse(question),
    expected,
    answer: output.answer,
  };
}

type JudgeResult = Pick<
  Assessment,
  "judge" | "judgeResponse" | "judgeError" | "judgeFailureUsage"
>;

export async function invokeJudge(
  runtime: RuntimePort,
  db: Database,
  scope: { runId: string; attemptId: string; passId: string },
  input: Parameters<RuntimePort["judge"]>[0],
): Promise<JudgeResult> {
  try {
    const result = await runtime.judge({
      ...input,
      onConfigured(configuration) {
        db.append({
          runId: scope.runId,
          attemptId: scope.attemptId,
          type: "judge.configured",
          message: "Recorded the judge model configuration.",
          data: { passId: scope.passId, configuration },
        });
      },
    });
    const { usage, ...verdict } = judgeVerdictSchema.parse(result);
    const judge = usage ? { ...verdict, usage } : verdict;
    return { judge, judgeResponse: jsonSchema.parse(judge) };
  } catch (error) {
    if (
      input.admissionSignal?.aborted &&
      error === input.admissionSignal.reason
    )
      throw error;
    const usage = classifyExecutionFailure(error).usage;
    const response =
      error instanceof Error && "evidence" in error
        ? jsonSchema.safeParse(error.evidence)
        : undefined;
    return {
      judgeError: errorMessage(error) || "The judge invocation failed.",
      ...(usage ? { judgeFailureUsage: usage } : {}),
      ...(response?.success ? { judgeResponse: response.data } : {}),
    };
  }
}

export function llmJudgment(
  judgment: PassJudgment,
  assessment: JudgeResult & Pick<Assessment, "judgeRequest">,
): PassJudgment {
  const { judge, judgeError, judgeRequest: request } = assessment;
  const usage = judge?.usage ?? assessment.judgeFailureUsage;
  const response =
    assessment.judgeResponse ?? (judge ? jsonSchema.parse(judge) : undefined);
  return {
    ...judgment,
    status: judgeError
      ? "error"
      : judge?.verdict === true
        ? "correct"
        : judge?.verdict === false
          ? "incorrect"
          : "unjudged",
    explanation:
      judgeError ?? judge?.explanation ?? "The judge returned no explanation.",
    ...(request !== undefined ? { request } : {}),
    ...(response !== undefined ? { response } : {}),
    ...(usage ? { usage } : {}),
  };
}
