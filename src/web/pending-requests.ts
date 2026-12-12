import {
  agentSchema,
  type JudgeConfig,
  type CommandInput,
  type LaunchInput,
} from "../contracts.js";
import { z } from "zod";
import { canonical } from "../contracts/canonical.js";

const pending = z.object({
  key: z.string().uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
type Pending = z.infer<typeof pending>;

export async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function requestDigest(input: unknown): Promise<string> {
  return sha256(canonical(input));
}

// Earlier editors kept the inherited target prompt even after a rubric edit.
// The engine checks the whole request, so replay the matching body as well as its key.
export function previousJudgeRequest<
  T extends LaunchInput | CommandInput<"runs.assess" | "runs.retry-assessment">,
>(input: T, original?: JudgeConfig): T | undefined {
  if (!("judge" in input)) return;
  const prompt = original?.agent?.systemPrompt;
  const { judge } = input;
  if (
    prompt !== agentSchema.shape.systemPrompt.parse(undefined) ||
    prompt === original?.instructions ||
    !judge?.agent ||
    judge.agent.systemPrompt !== judge.instructions ||
    judge.instructions === prompt
  )
    return;
  return {
    ...input,
    judge: { ...judge, agent: { ...judge.agent, systemPrompt: prompt } },
  };
}

const storageError =
  "No request was sent. This browser could not save the retry key. Check tab storage before starting again.";

// Setup used a single record before multiple launches could await acknowledgment.
export function pendingRequests(storageKey: string): Pending[] {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw === null) return [];
    const value: unknown = JSON.parse(raw);
    return pending.array().parse(Array.isArray(value) ? value : [value]);
  } catch {
    throw new Error(storageError);
  }
}

function save(storageKey: string, entries: Pending[]) {
  if (!entries.length) sessionStorage.removeItem(storageKey);
  else
    sessionStorage.setItem(
      storageKey,
      JSON.stringify(entries.length === 1 ? entries[0] : entries),
    );
}

export function reserveRequestKey(
  storageKey: string,
  digest: string,
  aliases: string[] = [],
): string {
  const entries = pendingRequests(storageKey);
  const exact = entries.find((entry) => entry.digest === digest);
  if (exact) return exact.key;
  const prior = entries.find((entry) => aliases.includes(entry.digest));
  const key = prior?.key ?? crypto.randomUUID();
  if (prior) prior.digest = digest;
  else entries.push({ key, digest });
  try {
    save(storageKey, entries);
  } catch {
    throw new Error(storageError);
  }
  return key;
}

export function clearRequestKey(storageKey: string, key: string) {
  const entries = pendingRequests(storageKey);
  save(
    storageKey,
    entries.filter((entry) => entry.key !== key),
  );
}
