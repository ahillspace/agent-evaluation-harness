import {
  executionFailureSchema,
  type ExecutionFailure,
} from "../contracts/execution-failure.js";

const failureCategories = new Map<string, ExecutionFailure["category"]>([
  ["timeout", "timeout"],
  ["tool_failure", "tool"],
  ["tool_rejected", "tool"],
  ["configuration_error", "configuration"],
  ["answer_missing", "missing-answer"],
  ["submission_rejected", "submission"],
  ["authentication_failed", "authentication"],
  ["credentials_unavailable", "authentication"],
  ["target_failure", "harness"],
  ["cleanup_failed", "harness"],
  ["infrastructure_failure", "harness"],
  ["output_limit", "harness"],
]);

export function classifyExecutionFailure(error: unknown): ExecutionFailure {
  const object =
    error !== null && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  const declared = executionFailureSchema.safeParse(object.executionFailure);
  if (declared.success) return declared.data;
  const code = String(object.code ?? "unknown");
  return {
    category: failureCategories.get(code) ?? "unknown",
    transient: false,
    retrySafety: code === "credentials_unavailable" ? "not-started" : "unknown",
  };
}

export function automaticRetryDelay(
  failure: ExecutionFailure,
  dispatchedAttempts: number,
  kind: string,
  random = Math.random(),
): number | undefined {
  if (
    kind !== "managed" ||
    dispatchedAttempts >= 3 ||
    !failure.transient ||
    !["not-started", "no-side-effects"].includes(failure.retrySafety) ||
    !["provider-capacity", "rate-limit"].includes(failure.category) ||
    (failure.retryAfterMs ?? 0) > 30000
  )
    return undefined;
  const exponential = Math.min(
    10000,
    500 * 2 ** Math.max(0, dispatchedAttempts - 1),
  );
  return Math.min(
    30000,
    Math.max(
      failure.retryAfterMs ?? 0,
      Math.round(exponential * (1 + Math.max(0, Math.min(1, random)))),
    ),
  );
}
