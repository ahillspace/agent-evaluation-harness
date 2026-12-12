import {
  agentSchema,
  jevProfileSettingsSchema,
  judgeSchema,
  type AgentConfig,
  type JudgeConfig,
  type JevProfileSettings,
} from "../contracts.js";

/** Explicit defaults for new profiles; published profiles keep their saved criteria. */
export function answerOnlyJevSettings(): JevProfileSettings {
  return jevProfileSettingsSchema.parse({});
}

const defaultJudgeInstructions = judgeSchema.parse({}).instructions;
const defaultSystemPrompt = agentSchema.shape.systemPrompt.parse(undefined);

type JudgePrompts = Pick<JudgeConfig, "instructions"> & {
  agent?: Pick<AgentConfig, "systemPrompt">;
};
export function separateJudgePrompt(
  judge: JudgePrompts | undefined,
): string | undefined {
  const prompt = judge?.agent?.systemPrompt;
  return prompt === defaultSystemPrompt || prompt === judge?.instructions
    ? undefined
    : prompt;
}
export function judgeEvidenceRequirement(
  judge: JudgePrompts & Pick<JudgeConfig, "evidenceRequirement">,
) {
  if (judge.evidenceRequirement) return judge.evidenceRequirement;
  return judge.instructions === defaultJudgeInstructions &&
    !separateJudgePrompt(judge)?.trim()
    ? "answer"
    : "unspecified";
}
