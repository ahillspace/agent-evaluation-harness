import type { Json, RuntimeEvent } from "../../contracts.js";
import {
  fitsJsonDepth,
  jsonSchema,
  sqliteJsonDepth,
} from "../../contracts/json.js";
import {
  DuplicateJsonMemberError,
  ExactJsonError,
  parseExactJson,
} from "../../contracts/json-numbers.js";
import {
  httpRequestLimit,
  httpTargetSchema,
  isHttpHeaderValue,
  type HttpTargetConfig,
} from "../../contracts/http-target.js";
import { postOnce, readResponse } from "../http-transport.js";
import {
  buildHttpRequest,
  extractHttpAnswer,
  type HttpPublicInput,
} from "./http-mapping.js";

export class HttpTargetFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly remoteCompletion: "not-dispatched" | "unknown",
    public readonly evidence?: {
      request?: Json;
      startedAt: string;
      finishedAt: string;
      httpStatus?: number;
    },
  ) {
    super(message);
    this.name = "HttpTargetFailure";
  }
}
export interface HttpTargetResult {
  answer: Json;
  request: Json;
  response: Json;
  httpStatus: number;
  startedAt: string;
  finishedAt: string;
  remoteCompletion: "observed";
}
export interface HttpTargetInput extends HttpPublicInput {
  configuration: HttpTargetConfig;
  credential?: string;
  timeoutMs: number;
  deadlineAt?: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  onDispatch(): Promise<void>;
  onEvent(event: RuntimeEvent): void;
}
function containsCredential(value: Json, credential: string): boolean {
  if (typeof value === "string") return value.includes(credential);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, item]) =>
      key.includes(credential) || containsCredential(item, credential),
  );
}

export async function executeHttpTarget(
  input: HttpTargetInput,
): Promise<HttpTargetResult> {
  let dispatched = false;
  let screenedRequest: Json | undefined;
  let httpStatus: number | undefined;
  const startedAt = new Date().toISOString();
  const deadline = input.deadlineAt ?? performance.now() + input.timeoutMs;
  // Direct invocations supply only a duration. Registry calls already carry a timed signal.
  const timeout =
    input.deadlineAt === undefined
      ? AbortSignal.timeout(input.timeoutMs)
      : undefined;
  const signal = timeout
    ? AbortSignal.any([input.signal, timeout])
    : input.signal;
  const failure = (code: string, message: string) => {
    const summary = {
      startedAt,
      finishedAt: new Date().toISOString(),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
    const evidence =
      screenedRequest === undefined
        ? summary
        : { ...summary, request: screenedRequest };
    return new HttpTargetFailure(
      code,
      message,
      dispatched ? "unknown" : "not-dispatched",
      Buffer.byteLength(JSON.stringify(evidence)) <= input.maxOutputBytes
        ? evidence
        : summary,
    );
  };
  const checkDeadline = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline)
      throw failure("timeout", "The request deadline expired.");
  };
  try {
    signal.throwIfAborted();
    const configuration = httpTargetSchema.parse(input.configuration);
    if (
      input.credential &&
      containsCredential(configuration as Json, input.credential)
    )
      throw failure(
        "credential_leak",
        "Public endpoint configuration contains a configured credential.",
      );
    const request = buildHttpRequest(configuration, input);
    const serialized = JSON.stringify(request);
    if (
      Buffer.byteLength(serialized) >
      Math.min(httpRequestLimit, input.maxOutputBytes)
    )
      throw failure("request_too_large", "The request exceeds its byte limit.");
    if (input.credential && containsCredential(request, input.credential)) {
      throw failure(
        "credential_leak",
        "The request contains a configured credential.",
      );
    }
    const headers = { ...configuration.headers };
    if (configuration.authentication.kind !== "none") {
      if (!input.credential || !isHttpHeaderValue(input.credential))
        throw failure(
          "credentials_unavailable",
          "A valid endpoint credential is required.",
        );
      if (configuration.authentication.kind === "bearer")
        headers.Authorization = `Bearer ${input.credential}`;
      else headers[configuration.authentication.header] = input.credential;
    }
    screenedRequest = request;
    checkDeadline();
    await input.onDispatch();
    checkDeadline();
    const response = await postOnce(
      configuration.endpoint,
      headers,
      serialized,
      signal,
      {
        checkDeadline,
        onSubmitted() {
          dispatched = true;
          input.onEvent({
            type: "request.dispatched",
            message:
              "Request submitted to the HTTP client. Remote completion is unknown.",
          });
          checkDeadline();
        },
      },
    );
    httpStatus = response.statusCode;
    if (
      !httpStatus ||
      httpStatus < 200 ||
      httpStatus >= 300 ||
      httpStatus === 202 ||
      httpStatus === 204 ||
      httpStatus === 206
    ) {
      response.destroy();
      throw failure(
        httpStatus === 401 ? "authentication_failed" : "http_error",
        `The endpoint returned unsupported HTTP status ${httpStatus}.`,
      );
    }
    const body = await readResponse(
      response,
      Math.min(4_194_304, input.maxOutputBytes),
      signal,
      failure,
    );
    checkDeadline();
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      throw failure(
        "invalid_json",
        "The endpoint response is not valid UTF-8 JSON.",
      );
    }
    if (input.credential && text.includes(input.credential))
      throw failure(
        "credential_leak",
        "The endpoint response contains a configured credential; the answer was not accepted.",
      );
    let parsed: Json;
    try {
      parsed = jsonSchema.parse(parseExactJson(text));
    } catch (error) {
      if (error instanceof DuplicateJsonMemberError)
        throw failure(
          "protocol_error",
          "The endpoint returned duplicate JSON member names.",
        );
      throw failure(
        "invalid_json",
        error instanceof ExactJsonError
          ? "A JSON number would lose precision. Return exact decimal values as strings."
          : "The endpoint did not return a valid JSON response.",
      );
    }
    // The response is nested inside the attempt, output and transport objects.
    if (!fitsJsonDepth(parsed, sqliteJsonDepth - 3))
      throw failure(
        "protocol_error",
        "The endpoint response is too deeply nested to save.",
      );
    if (input.credential && containsCredential(parsed, input.credential))
      throw failure(
        "credential_leak",
        "The endpoint response contains a configured credential; the answer was not accepted.",
      );
    let answer: Json;
    try {
      answer = extractHttpAnswer(parsed, configuration.answerPointer);
    } catch {
      throw failure(
        "answer_missing",
        "The configured answer field is missing from the endpoint response.",
      );
    }
    checkDeadline();
    input.onEvent({
      type: "request.completed",
      message: "Answer received.",
      data: { httpStatus },
    });
    return {
      answer,
      request,
      response: parsed,
      httpStatus,
      startedAt,
      finishedAt: new Date().toISOString(),
      remoteCompletion: "observed",
    };
  } catch (error) {
    if (input.signal.aborted)
      throw failure(
        "interrupted",
        "The harness stopped waiting. Dispatched remote work might continue.",
      );
    if (timeout?.aborted)
      throw failure(
        "timeout",
        "The request deadline expired. Dispatched remote work might continue.",
      );
    if (error instanceof HttpTargetFailure) throw error;
    throw failure(
      dispatched ? "transport_error" : "configuration_error",
      dispatched
        ? "The endpoint request failed. Remote completion is unknown."
        : "The endpoint configuration could not be prepared.",
    );
  }
}
