import { executionFailureSchema } from "../contracts/execution-failure.js";

/** Cleanup can report an interruption or late provider rejection after timeout. */
export function invocationTimeout(error: unknown, message: string) {
  const details = error && typeof error === "object" ? error : {};
  const failure = executionFailureSchema.safeParse(
    "executionFailure" in details ? details.executionFailure : undefined,
  );
  return Object.assign(new Error(message), details, {
    code: "timeout",
    ...(failure.success
      ? {
          executionFailure: {
            category: "timeout",
            transient: false,
            retrySafety: failure.data.retrySafety,
            usage: failure.data.usage,
          },
        }
      : {}),
  });
}

/** Covers admission waits and provider work, while still awaiting complete cleanup. */
export async function withInvocationDeadline<T>(
  timeoutMs: number,
  requestedSignal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
  admissionSignal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([requestedSignal, timeout]);
  try {
    admissionSignal?.throwIfAborted();
    signal.throwIfAborted();
    const value = await operation(signal);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "cleanup_failed"
    )
      throw error;
    // Halt and Cancel abort both signals. Only a rejected admission proves work never started.
    if (admissionSignal?.aborted && error === admissionSignal.reason)
      throw error;
    if (requestedSignal.aborted)
      throw Object.assign(
        new Error("The invocation was interrupted."),
        error && typeof error === "object" ? error : {},
        { code: "interrupted" },
      );
    if (timeout.aborted)
      throw invocationTimeout(error, "The invocation exceeded its time limit.");
    throw error;
  }
}
