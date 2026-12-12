import type { JudgeConfig } from "../contracts.js";
import { separateJudgePrompt } from "../contracts/answer-only-judge.js";
import { Field } from "./ui.js";

export function JudgeInstructions({
  original,
  value,
  onChange,
}: {
  original?: JudgeConfig;
  value: string;
  onChange: (value: string) => void;
}) {
  const prompt = separateJudgePrompt(original);
  return (
    <>
      <Field label="Judge instructions">
        <textarea
          aria-label="Judge instructions"
          rows={4}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      {prompt !== undefined && (
        <Field
          label="Saved judge system prompt"
          help="The judge also receives this separate system prompt. Editing the instructions leaves it unchanged."
        >
          <textarea
            aria-label="Saved judge system prompt"
            readOnly
            rows={3}
            value={prompt}
          />
        </Field>
      )}
    </>
  );
}
