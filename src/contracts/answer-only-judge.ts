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

export function judgeEvidenceRequirement(
  judge: Pick<JudgeConfig, "instructions" | "evidenceRequirement"> & {
    agent?: Pick<AgentConfig, "systemPrompt">;
  },
) {
  if (judge.evidenceRequirement) return judge.evidenceRequirement;
  const prompt = judge.agent?.systemPrompt;
  return judge.instructions === defaultJudgeInstructions &&
    (!prompt?.trim() ||
      prompt === defaultSystemPrompt ||
      prompt === judge.instructions)
    ? "answer"
    : "unspecified";
}
