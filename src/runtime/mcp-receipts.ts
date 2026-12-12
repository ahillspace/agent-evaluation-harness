export const recordedAnswerReceipt = "Answer recorded.";
export const immutableAnswerReceipt =
  "An answer is already recorded and cannot be changed. End this attempt without submitting again.";

export function receiptContent(
  content: unknown,
  expected = immutableAnswerReceipt,
): boolean {
  return (
    content === expected ||
    (Array.isArray(content) &&
      content.length === 1 &&
      content[0]?.text === expected)
  );
}
