import { expect, it } from "vitest";
import { summarizeProviderActivity } from "./provider-activity.js";
import { HarnessUsage } from "./usage.js";

it("does not treat a Codex generation with no token counters as free", () => {
  const omitted = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 };
  expect(HarnessUsage.replay("codex", [omitted])).toBeUndefined();
  expect(
    HarnessUsage.replay("codex", [{ ...omitted, input_tokens: 10 }]),
  ).toEqual({ inputTokens: 10, outputTokens: 0, cachedInputTokens: 0 });
});

it("splits explicitly reported Codex cache writes without inventing missing classes", () => {
  const split = (writes?: number) =>
    summarizeProviderActivity(
      "codex",
      [
        {
          type: "turn.completed",
          usage: {
            input_tokens: 20,
            cached_input_tokens: 4,
            output_tokens: 10,
            ...(writes === undefined
              ? {}
              : { cache_write_input_tokens: writes }),
          },
        },
      ],
      [],
    )?.tokens;
  expect(split(6)).toEqual({
    newInputTokens: 10,
    cacheReadTokens: 4,
    cacheWriteTokens: 6,
    outputTokens: 10,
  });
  expect(split(0)).toMatchObject({ newInputTokens: 16, cacheWriteTokens: 0 });
  expect(split()).toEqual({
    newInputTokens: 16,
    cacheReadTokens: 4,
    outputTokens: 10,
  });
  for (const invalid of [17, -1, 2.5])
    expect(split(invalid)).toEqual({ outputTokens: 10 });
});
