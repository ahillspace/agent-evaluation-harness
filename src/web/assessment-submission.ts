import type { CommandInput, JudgeConfig } from "../contracts.js";
import { command } from "./api.js";
import {
  clearRequestKey,
  requestDigest,
  pendingRequests,
  previousJudgeRequest,
  reserveRequestKey,
} from "./pending-requests.js";

export async function submitAssessment<
  K extends "runs.assess" | "runs.retry-assessment",
>(
  workspaceId: string | undefined,
  operation: K,
  input: CommandInput<K>,
  originalJudge?: JudgeConfig,
) {
  if (!workspaceId)
    throw new Error("Wait for the workspace to load before scoring.");
  const storageKey = `aeh.${operation}.v1:${workspaceId}:${input.runId}`;
  let digest = await requestDigest(input);
  const previous = previousJudgeRequest<CommandInput<K>>(input, originalJudge);
  const pending = previous ? pendingRequests(storageKey) : [];
  if (
    previous &&
    pending.length &&
    !pending.some((entry) => entry.digest === digest)
  ) {
    const old = await requestDigest(previous);
    if (pending.some((entry) => entry.digest === old)) {
      input = previous;
      digest = old;
    }
  }
  const idempotencyKey = reserveRequestKey(storageKey, digest);
  let pass;
  try {
    pass = await command(operation, { ...input, idempotencyKey });
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      cause.code !== "internal_error"
    )
      throw cause;
    throw new Error(
      "Could not confirm the saved score. Check Saved score or retry unchanged in this tab to recover the same request. Changing the request can incur another charge.",
      { cause },
    );
  }
  try {
    clearRequestKey(storageKey, idempotencyKey);
  } catch {
    throw new Error(
      "The score was saved, but this tab could not clear its retry key. Check Saved score before requesting another assessment.",
    );
  }
  return pass;
}
