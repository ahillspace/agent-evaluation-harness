import { expect, it } from "vitest";
import type { Question } from "../contracts.js";
import { MAX_COMMAND_BYTES } from "../contracts/command-input.js";
import { parseQuestions } from "./drafts.js";
import {
  nextQuestionId,
  formatTags,
  parseTags,
  compactBankInput,
} from "./bank-draft.js";

const original = parseQuestions("question,expected\nOrders?,1\nCustomers?,2");

it("reserves the initial IDs after deleting or renaming rows", () => {
  expect(nextQuestionId([original[0]!], original)).toBe("q3");
  expect(nextQuestionId([{ id: "q3" }], original)).toBe("q4");
});

it("requires explicit IDs when CSV positions would replace published tasks", () => {
  expect(() =>
    parseQuestions("question,expected\nCustomers?,2\nOrders?,1", original),
  ).toThrow(/CSV row 2.*q1/);
  expect(() =>
    parseQuestions(
      "id,question,expected\nq1,Orders?,1\n,Replacements?,2",
      original,
    ),
  ).toThrow(/CSV row 3.*q2/);
  expect(
    parseQuestions(
      "id,question,expected\nq2,Customers?,2\nq1,Orders?,1",
      original,
    ),
  ).toEqual(original.toReversed());
  expect(
    parseQuestions(
      "question,expected\nOrders?,10\nCustomers?,2\nNew?,3",
      original,
    ).map((q) => q.id),
  ).toEqual(["q1", "q2", "q3"]);
});

it("retains imported tags when appending ordinary comma-separated tags", () => {
  const tags = ["Portland, OR", 'say "hi"', " extra ", "", "a\nb", "Sales"];
  expect(parseTags(formatTags(tags) + ", West, Revenue, ")).toEqual([
    ...tags,
    "West",
    "Revenue",
  ]);
  expect(parseTags("a, b, ,c")).toEqual(["a", "b", "c"]);
  expect(() => parseTags('"unterminated')).toThrow(/tag/i);
});

it("only elides exactly reproducible formats on oversized bank requests", () => {
  const column = { name: "Total", type: "integer" as const };
  const table = (nullable: boolean): Question => ({
    id: String(nullable),
    text: "Total?",
    tags: [],
    expected: { type: "table", columns: [column], rows: [{ Total: 1 }] },
    answerFormat: { type: "table", columns: [{ ...column, nullable }] },
  });
  const questions = [table(true), table(false)];
  const small = { name: "Sales", questions };
  expect(compactBankInput(small)).toEqual(small);
  const padding = "x".repeat(100_000);
  const large: typeof small = {
    ...small,
    questions: [
      ...questions,
      ...Array.from({ length: 79 }, (_, i) => ({
        id: "q" + i,
        text: padding,
        expected: 0,
        tags: [],
      })),
      { id: "last", text: "é", expected: 0, tags: [] },
    ],
  };
  const last = large.questions.at(-1)!;
  // The multibyte character puts this request one byte over the limit.
  last.text += "x".repeat(MAX_COMMAND_BYTES - JSON.stringify(large).length);
  const compact = compactBankInput(large);
  expect(
    new TextEncoder().encode(JSON.stringify(compact)).length,
  ).toBeLessThanOrEqual(MAX_COMMAND_BYTES);
  expect(compact.questions[0]?.answerFormat).toBeUndefined();
  expect(compact.questions[1]?.answerFormat).toEqual(table(false).answerFormat);
  expect(large.questions[0]?.answerFormat).toBeDefined();
  // Dropping the default format is no longer enough to fit this revision.
  last.text += "x".repeat(500);
  expect(() => compactBankInput(large)).toThrow(/8 MB limit/);
});

it("checks the final UTF-8 size even when there are no formats to remove", () => {
  const question = { id: "q1", text: "Orders?", expected: "", tags: [] };
  const input = { name: "Sales", questions: [question] };
  question.expected = "x".repeat(
    MAX_COMMAND_BYTES - JSON.stringify(input).length,
  );
  expect(compactBankInput(input)).toBe(input);
  question.expected += "é";
  expect(() => compactBankInput(input)).toThrow(/8 MB limit/);
});
