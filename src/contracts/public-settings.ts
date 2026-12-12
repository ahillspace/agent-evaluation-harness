/** Environment variables often prefix a credential name with the provider. */
export const environmentCredential = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

const credentialField =
  /(?:^|[-_])(?:password|secret|token|authorization|credentials?|signature)$/iu;

// Provider prefixes and separators differ between saved settings, HTTP and
// environment names. Match a credential suffix, leaving token names and counts public.
const credentialSuffix =
  /(?:apiKey|accessKey|subscriptionKey|privateKey|patValue|clientSecret|tokenSecret|accessToken|refreshToken|sessionToken|authToken|bearerToken|bearerTokenBedrock)$/iu;

export function isCredentialField(name: string, environment: boolean): boolean {
  const key = name.trim();
  return (
    credentialField.test(key) ||
    credentialSuffix.test(key.replace(/[-_]/gu, "")) ||
    (environment && environmentCredential.test(key))
  );
}

export function hasCredentialFields(
  value: unknown,
  environment = false,
): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value))
    return value.some((entry) => hasCredentialFields(entry, environment));
  return Object.entries(value).some(
    ([name, entry]) =>
      isCredentialField(name, environment) ||
      hasCredentialFields(entry, environment || name === "environment"),
  );
}
