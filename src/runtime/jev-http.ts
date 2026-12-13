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
function tokenLimitResponse(status: number, response: Json): boolean {
  if (![400, 413, 422].includes(status)) return false;
  const body =
    response && typeof response === "object" && !Array.isArray(response)
      ? response
      : {};
  return [body.error, body.detail, body].some(
    (value) =>
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      [value.code, value.error_type, value.type].some(
        (code) =>
          typeof code === "string" &&
          [
            "max_tokens_exceeded",
            "context_length_exceeded",
            "token_limit_exceeded",
          ].includes(code),
      ),
  );
}

const requestSubject = /^(?:request|input|context|prompt|payload|comparison)$/i;

function capacityMessage(message: string, fieldValidation: boolean) {
  if (fieldValidation) return false;

  // A bare ceiling can stand alone. Within a sentence it qualifies the
  // preceding subject until a new subject introduces its own limit.
  let wholeInput: boolean | undefined;
  for (const part of message.split(/, |\b(?:but|and)\b/)) {
    const clause = part.trim().replace(/^(?:the|your|this) /, "");
    const measure =
      /^(?:model['’]s )?(?:max(?:imum)? )?(?:context (?:length|window)|(?:input |request )?token (?:count|limit)|capacity)\b/.test(
        clause,
      );
    const bound =
      /\b(?:at most|less than|fewer than|no more than|limited to|up to|maximum(?: of| is|:)?) \d[\d,]* (tokens?|characters?|bytes?)\b/.exec(
        clause,
      );
    const bare =
      bound?.index === 0 ||
      /^(?:too many tokens?|token limit|max(?:imum)? number of tokens)\b/.test(
        clause,
      );
    if (!bare) {
      const subject =
        /^(?:complete )?(\w+)(?: body| entity)?(?: size| length| tokens?| token count)? (?=(?:is|was|must|should|has|too|exceed(?:s|ed|ing)?|\w+ (?:too many|up to))\b)/.exec(
          clause,
        )?.[1];
      wholeInput =
        measure ||
        (subject !== undefined && requestSubject.test(subject)) ||
        /^model (?:accepts|supports)\b/.test(clause);
    }
    if (wholeInput === false) continue;

    const exceeded = /\bexceed(?:s|ed|ing)?\b(.*)/.exec(clause)?.[1];
    if (
      exceeded !== undefined &&
      (measure ||
        /\b(?:tokens?|context|capacity|length|size|bytes?|characters?)\b/.test(
          exceeded,
        ))
    )
      return true;
    if (
      /\btoo many tokens?\b/.test(clause) ||
      /\b(?:max(?:imum)? (?:context (?:length|window)|number of tokens)|token limit)(?: is| of|:)? \d/.test(
        clause,
      ) ||
      bound?.[1]?.startsWith("token") ||
      (wholeInput && (bound || /\btoo (?:long|large)\b/.test(clause)))
    )
      return true;
  }
  return false;
}

// Metering fields and echoed request values do not explain a rejection.
function capacityDiagnostic(
  value: Json | undefined,
  fieldValidation = false,
): boolean {
  if (typeof value === "string")
    return value
      .toLowerCase()
      .replace(/[_-]/g, " ")
      .replace(/\s+/g, " ")
      .split(/[.!?;]/)
      .some((sentence) => capacityMessage(sentence, fieldValidation));
  if (Array.isArray(value))
    return value.some((item) => capacityDiagnostic(item, fieldValidation));
  if (!value || typeof value !== "object") return false;
  const location = Array.isArray(value.loc) ? value.loc.at(-1) : undefined;
  const field =
    fieldValidation ||
    (typeof location === "string" &&
      location !== "body" &&
      !requestSubject.test(location));
  return [
    value.error,
    value.detail,
    value.message,
    value.msg,
    value.code,
    value.error_type,
    value.type,
  ].some((item) => capacityDiagnostic(item, field));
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
