import type { CommandInput } from "../contracts.js";
import { command } from "./api.js";
import {
  clearRequestKey,
  requestDigest,
  reserveRequestKey,
} from "./pending-requests.js";

export async function submitAssessment<
  K extends "runs.assess" | "runs.retry-assessment",
>(workspaceId: string | undefined, operation: K, input: CommandInput<K>) {
  if (!workspaceId)
    throw new Error("Wait for the workspace to load before scoring.");
  const storageKey = `aeh.${operation}.v1:${workspaceId}:${input.runId}`;
  const digest = await requestDigest(input);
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
