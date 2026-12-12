/** Check decoded JSON so quotes and backslashes in a credential cannot hide it. */
export function containsCredential(
  value: unknown,
  secrets: readonly string[],
): boolean {
  if (typeof value === "string")
    return secrets.some(
      (secret) => secret.length > 0 && value.includes(secret),
    );
  if (!value || typeof value !== "object" || !secrets.length) return false;
  if (Array.isArray(value))
    return value.some((item) => containsCredential(item, secrets));
  return Object.entries(value).some(
    ([key, item]) =>
      containsCredential(key, secrets) || containsCredential(item, secrets),
  );
}
