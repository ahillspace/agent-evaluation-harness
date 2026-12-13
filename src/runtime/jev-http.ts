import { setTimeout as delay } from "node:timers/promises";
import {
  jevReportedUsage,
  jevTokenTotals,
  maxJevHttpAttempts,
} from "../contracts/jev-usage.js";
import type {
  ClassificationJudgePort,
  Json,
  TargetOutput,
  UsageReport,
} from "../contracts.js";
import { hasDuplicateJsonMembers } from "../contracts/json-members.js";
import { redact, redactJsonStrings } from "./harness.js";
import { withInvocationDeadline } from "./deadline.js";

export const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1";
export type HttpAttempt = {
  status: number;
  response: Json;
  requestId?: string;
  contextWindow?: "standard" | "long";
};
export class JevFailure extends Error {
  request?: Json;
  response?: Json;
  requestId?: string;
  usage?: TargetOutput["usage"];
  usageReports?: UsageReport[];
  httpStatus?: number;
  attempts?: HttpAttempt[];
  contextWindow?: "standard" | "long";
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "JevFailure";
  }
}
function redactDecoded(value: Json, secrets: string[]): Json {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value))
    return value.map((item) => redactDecoded(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redact(key, secrets),
        redactDecoded(item, secrets),
      ]),
    );
  return value;
}
function decodeResponse(
  text: string,
  secrets: string[],
): { kind: "valid" | "duplicate" | "invalid"; value: Json } {
  let duplicate = false;
  try {
    const parsed = JSON.parse(text) as Json;
    duplicate = hasDuplicateJsonMembers(text);
    if (duplicate)
      return { kind: "duplicate", value: redactJsonStrings(text, secrets) };
    return { kind: "valid", value: redactDecoded(parsed, secrets) };
  } catch {
    return { kind: duplicate ? "duplicate" : "invalid", value: text };
  }
}
async function boundedBody(
  response: Response,
  maximum: number,
): Promise<string> {
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw new JevFailure(
      "response_too_large",
      "The Jev response exceeds the response byte limit. No partial response was accepted.",
    );
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new JevFailure(
          "response_too_large",
          "The Jev response exceeds the response byte limit. No partial response was accepted.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new JevFailure(
      "invalid_provider_response",
      "TypeSafe returned invalid UTF-8.",
    );
  }
}
function retryDelay(header: string | null, attempt: number): number {
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0)
      return Math.min(seconds * 1000, 2_147_483_647);
    const date = Date.parse(header);
    if (Number.isFinite(date))
      return Math.min(Math.max(0, date - Date.now()), 2_147_483_647);
  }
  return 250 * 2 ** attempt;
}
function hasTokenLimitCode(value: Json | undefined): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return [value.code, value.error_type, value.type].some(
    (code) =>
      code === "max_tokens_exceeded" ||
      code === "context_length_exceeded" ||
      code === "token_limit_exceeded",
  );
}

function tokenLimitResponse(status: number, response: Json): boolean {
  if (![400, 413, 422].includes(status)) return false;
  if (!response || typeof response !== "object" || Array.isArray(response))
    return false;
  // Only an explicit envelope rejection permits another request.
  return [response.error, response.detail, response].some(hasTokenLimitCode);
}

const requestSubject = /^(?:request|input|context|prompt|payload|comparison)$/i;

// Match the limit immediately after its subject. A token count elsewhere
// in the same diagnostic is not evidence of a limit.
function requestLimit(predicate: string) {
  if (
    /^(?:is |was )?too (?:long|large)$/.test(predicate) ||
    /^(?:has|contains|uses) too many tokens?$/.test(predicate)
  )
    return true;

  const exceeded = /^exceed(?:s|ed|ing)? (?:the )?(.+)$/.exec(predicate)?.[1];
  if (exceeded)
    return /\b(?:\d[\d,]* (?:tokens?|characters?|bytes?)|context(?: window| length)?|capacity|token limit(?: of \d[\d,]*)?|number of tokens|length|size)$/.test(
      exceeded,
    );
  return /^(?:(?:must|should) (?:be|contain|have)|is|was) (?:at most|less than|fewer than|no more than|limited to|up to) \d[\d,]* (?:tokens?|characters?|bytes?)$/.test(
    predicate,
  );
}

function capacityMessage(sentence: string) {
  // A standalone ceiling after a comma qualifies the preceding subject.
  let allowBare = true;
  for (const part of sentence.split(/, |\b(?:but|and|while)\b/)) {
    const clause = part.trim().replace(/^(?:the|your|this) /, "");
    if (!clause) continue;
    const excess =
      /^too many tokens?(?: (?:in|for) (?:the |your )?(\w+))?$/.exec(clause);
    if (excess && (excess[1] ? requestSubject.test(excess[1]) : allowBare))
      return true;
    if (allowBare && /^maximum(?: of| is|:)? \d[\d,]* tokens?$/.test(clause))
      return true;
    if (/^model (?:accepts|supports) up to \d[\d,]* tokens?$/.test(clause))
      return true;

    const [, measure, limit] =
      /^((?:model['’]s )?(?:max(?:imum)? )?(?:context (?:window|length)|(?:request |input )?token (?:count|limit)|number of tokens|capacity)):? (.+)$/.exec(
        clause,
      ) ?? [];
    if (
      measure &&
      limit &&
      (allowBare || /\b(?:request|input|model|context)\b/.test(measure))
    ) {
      if (
        /^(?:(?:has been |was |is )?exceeded|exceeds? \d[\d,]*(?: tokens?)?)$/.test(
          limit,
        )
      )
        return true;
      // A count alone is metering. Only a declared maximum is a ceiling.
      if (
        /\b(?:max(?:imum)?|limit)\b/.test(measure) &&
        /^(?:is |of )?\d[\d,]*(?: tokens?)?$/.test(limit)
      )
        return true;
    }

    const [, subject, predicate] =
      /^(?:complete )?(\w+)(?: body| entity)?(?: size| length| tokens?| token count)? (.+)$/.exec(
        clause,
      ) ?? [];
    const request =
      subject && requestSubject.test(subject) ? predicate : undefined;
    if (request && requestLimit(request)) return true;
    allowBare = !!request && /^(?:is|was)\b/.test(request);
  }
  return false;
}

// Metering fields and echoed request values do not explain a rejection.
function capacityDiagnostic(value: Json | undefined): boolean {
  if (typeof value === "string")
    return value
      .toLowerCase()
      .replace(/[_-]/g, " ")
      .replace(/\s+/g, " ")
      .split(/[.!?;]/)
      .some(capacityMessage);
  if (Array.isArray(value)) return value.some(capacityDiagnostic);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value.loc)) {
    const path = value.loc[0] === "body" ? value.loc.slice(1) : value.loc;
    if (
      path.length &&
      (path.length !== 1 ||
        typeof path[0] !== "string" ||
        !requestSubject.test(path[0]))
    )
      return false;
  }
  if (hasTokenLimitCode(value)) return true;
  return [
    value.error,
    value.detail,
    value.message,
    value.msg,
    value.code,
    value.error_type,
    value.type,
  ].some(capacityDiagnostic);
}
function rejection(
  status: number,
  response: Json,
  tokenLimit: boolean,
  overload: boolean,
) {
  if (tokenLimit)
    return new JevFailure(
      "token_limit_exceeded",
      `TypeSafe did not judge this answer because the complete request exceeded its token limit (HTTP ${status}). The full request and response remain available; evidence was not truncated.`,
    );
  const message = `TypeSafe rejected the request (HTTP ${status}).`;
  if (status === 422) {
    const capacity = capacityDiagnostic(response);
    return new JevFailure(
      capacity ? "capacity_exceeded" : "invalid_request",
      capacity
        ? `${message} The request exceeded provider capacity. The full evidence was preserved.`
        : `${message} Check the preserved response for request validation details.`,
    );
  }
  if (status === 401 || status === 403)
    return new JevFailure("authentication_failed", message);
  return new JevFailure(
    overload ? "provider_unavailable" : "provider_failure",
    message,
  );
}

/** Retries only explicit admission rejections; ambiguous failures may already be billable. */
export async function jevHttp(input: {
  endpoint: string;
  apiKey: string;
  request?: Json;
  signal: AbortSignal;
  timeoutMs: number;
  maxResponseBytes?: number;
  secrets?: string[];
  onRequest?: (request: Json) => void;
  beforeRetry?: Parameters<
    ClassificationJudgePort["evaluate"]
  >[0]["beforeRetry"];
  onRetry?: Parameters<ClassificationJudgePort["evaluate"]>[0]["onRetry"];
  retryWithLongContext?: boolean;
}) {
  const secrets = [input.apiKey, ...(input.secrets ?? [])];
  const request =
    input.request === undefined
      ? undefined
      : (JSON.parse(redact(JSON.stringify(input.request), secrets)) as Json);
  const attempts: HttpAttempt[] = [];
  let lastResponse: Json | undefined;
  let requestId: string | undefined;
  let status: number | undefined;
  const reports: UsageReport[] = [];
  let inFlight = false;
  let contextWindow: "standard" | "long" = "standard";
  let overloadRetries = 0;
  try {
    return await withInvocationDeadline(
      input.timeoutMs,
      input.signal,
      async (signal) => {
        for (let attempt = 0; attempt < maxJevHttpAttempts; attempt++) {
          signal.throwIfAborted();
          if (attempt === 0 && request !== undefined)
            input.onRequest?.(request);
          inFlight = true;
          lastResponse = undefined;
          requestId = undefined;
          status = undefined;
          let response: Response;
          try {
            response = await fetch(input.endpoint, {
              method: request === undefined ? "GET" : "POST",
              headers: {
                authorization: `Bearer ${input.apiKey}`,
                ...(request === undefined
                  ? {}
                  : { "content-type": "application/json" }),
                ...(contextWindow === "long"
                  ? { "TypeSafe-Danger-Zone-Long-Context": "true" }
                  : {}),
              },
              body: request === undefined ? undefined : JSON.stringify(request),
              signal,
              redirect: "manual",
            });
          } catch {
            throw new JevFailure(
              "provider_failure",
              "The TypeSafe request failed before a complete HTTP response. It was not retried because provider usage is unknown.",
            );
          }
          status = response.status;
          requestId =
            response.headers.get("x-request-id") ??
            response.headers.get("request-id") ??
            undefined;
          if (requestId) requestId = redact(requestId, secrets);
          const text = redact(
            await boundedBody(response, input.maxResponseBytes ?? 1_048_576),
            secrets,
          );
          const decoded = decodeResponse(text, secrets);
          lastResponse = decoded.value;
          attempts.push({
            status,
            response: lastResponse,
            ...(requestId ? { requestId } : {}),
            contextWindow,
          });
          if (decoded.kind === "duplicate")
            throw new JevFailure(
              "invalid_provider_response",
              "TypeSafe returned duplicate JSON member names. Inspect the preserved response.",
            );
          const tokenLimit = tokenLimitResponse(status, lastResponse);
          const usage = jevReportedUsage(lastResponse);
          const overload = status === 429 || status === 529;
          if (usage || (!overload && !tokenLimit)) reports.push({ usage });
          inFlight = false;
          const expand =
            tokenLimit &&
            input.retryWithLongContext &&
            contextWindow === "standard" &&
            request !== undefined;
          if (expand || (overload && overloadRetries < 2)) {
            input.onRetry?.({
              attempts: [...attempts],
              contextWindow,
              usageReports: [...reports],
            });
            if (!expand)
              await delay(
                retryDelay(
                  response.headers.get("retry-after"),
                  overloadRetries++,
                ),
                undefined,
                { signal },
              );
            signal.throwIfAborted();
            const nextWindow = expand ? "long" : contextWindow;
            input.beforeRetry?.(nextWindow);
            contextWindow = nextWindow;
            continue;
          }
          if (!response.ok)
            throw rejection(status, lastResponse, tokenLimit, overload);
          if (decoded.kind === "invalid")
            throw new JevFailure(
              "invalid_provider_response",
              "TypeSafe returned invalid JSON.",
            );
          return {
            response: lastResponse,
            requestId,
            attempts,
            contextWindow,
            ...jevTokenTotals(reports),
          };
        }
        throw new JevFailure(
          "provider_unavailable",
          "TypeSafe remained unavailable after bounded retries.",
        );
      },
    );
  } catch (error) {
    const failure =
      error instanceof JevFailure
        ? error
        : new JevFailure(
            error &&
              typeof error === "object" &&
              "code" in error &&
              typeof error.code === "string"
              ? error.code
              : "provider_failure",
            error instanceof Error
              ? redact(error.message, secrets)
              : "TypeSafe evaluation failed.",
          );
    if (inFlight) reports.push({});
    Object.assign(failure, {
      request,
      response: lastResponse,
      requestId,
      httpStatus: status,
      attempts,
      contextWindow,
      ...(inFlight || attempts.length ? jevTokenTotals(reports) : {}),
    });
    throw failure;
  }
}
