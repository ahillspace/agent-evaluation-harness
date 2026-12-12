import type { Question } from "../contracts.js";
import {
  defaultPublicFormat,
  deriveAnswerFormat,
} from "../contracts/answer-format.js";
import { canonical } from "../contracts/canonical.js";
import {
  MAX_COMMAND_BYTES,
  serializeCommand,
} from "../contracts/command-input.js";

export function nextQuestionId(
  items: Pick<Question, "id">[],
  source: Question[],
) {
  const ids = new Set([...source, ...items].map((question) => question.id));
  let number = items.length + 1;
  while (ids.has(`q${number}`)) number++;
  return `q${number}`;
}

// Quote only tags that cannot round-trip through an ordinary comma-separated input.
export function formatTags(tags: string[]) {
  return tags
    .map((tag) =>
      !tag || tag.trim() !== tag || /[,"\r\n]/.test(tag)
        ? JSON.stringify(tag)
        : tag,
    )
    .join(", ");
}

export function parseTags(text: string) {
  const tags: string[] = [];
  const field = /(?:\s*("(?:[^"\\]|\\.)*")\s*|([^",]*))(?:,|$)/y;
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match)
      throw new Error(
        "Use comma-separated tags. Quote tags containing commas as JSON strings.",
      );
    const [, quoted, plain] = match;
    if (quoted) tags.push(JSON.parse(quoted) as string);
    else if (plain?.trim()) tags.push(plain.trim());
  }
  return tags;
}

function fitsCommand(input: unknown) {
  return (
    new TextEncoder().encode(serializeCommand(input)).length <=
    MAX_COMMAND_BYTES
  );
}

// Exports include public formats that the catalog added to the original request.
export function compactBankInput<T extends { questions: Question[] }>(
  input: T,
): T {
  if (fitsCommand(input)) return input;
  let reduced = false;
  const questions = input.questions.map((question) => {
    if (!question.answerFormat) return question;
    const derived = defaultPublicFormat(deriveAnswerFormat(question.expected));
    if (canonical(question.answerFormat) !== canonical(derived))
      return question;
    reduced = true;
    const { answerFormat: _format, ...rest } = question;
    return rest;
  });
  const compact = { ...input, questions };
  if (!reduced || !fitsCommand(compact))
    throw new Error(
      "The bank exceeds the 8 MB limit. Reduce the content or split the questions into smaller banks before publishing.",
    );
  return compact;
}
