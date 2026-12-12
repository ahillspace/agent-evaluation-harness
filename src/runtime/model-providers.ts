import { z } from "zod";
import type { Json, RuntimePort } from "../contracts.js";
import { modelIdSchema } from "../contracts/harnesses.js";
import { containsCredential } from "./credential-check.js";

export const MODEL_PROVIDERS = [
  "openai",
  "anthropic",
  "openrouter",
  "amazon-bedrock",
] as const;
export const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, "Use HTTPS (or loopback HTTP) without credentials, query parameters, or fragments.");
const httpSettings = z
  .object({
    baseUrl: endpoint.optional(),
    authMode: z.enum(["api-key", "bearer"]).default("api-key"),
  })
  .strict();
export const bedrockRegionPattern = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const bedrockSettings = z
  .object({
    baseUrl: endpoint.optional(),
    authMode: z.literal("bearer").default("bearer"),
    region: z.string().regex(bedrockRegionPattern),
  })
  .strict();
export function modelProviderSettings(
  provider: string,
  settings: Record<string, Json>,
): Record<string, Json> {
  if (!MODEL_PROVIDERS.some((value) => value === provider))
    throw new Error(`Unsupported model provider: ${provider}.`);
  return (provider === "amazon-bedrock" ? bedrockSettings : httpSettings).parse(
    settings,
  );
}
const keys: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "amazon-bedrock": "AWS_BEARER_TOKEN_BEDROCK",
};
export function providerEnvironment(
  provider: string,
  settings: Record<string, Json>,
  secret: string,
): Record<string, string> {
  const validated = modelProviderSettings(provider, settings);
  const key =
    provider === "anthropic" && validated.authMode === "bearer"
      ? "ANTHROPIC_AUTH_TOKEN"
      : keys[provider]!;
  return {
    [key]: secret,
    ...(typeof validated.baseUrl === "string"
      ? {
          [`${provider.toUpperCase().replaceAll("-", "_")}_BASE_URL`]:
            validated.baseUrl,
        }
      : {}),
    ...(provider === "amazon-bedrock"
      ? { AWS_REGION: String(validated.region) }
      : {}),
  };
}
export function openCodeProvider(
  model: string,
  env: Record<string, string>,
): Record<string, unknown> {
  const provider = model.split("/")[0]!;
  const key =
    provider === "anthropic" && env.ANTHROPIC_AUTH_TOKEN
      ? "ANTHROPIC_AUTH_TOKEN"
      : keys[provider];
  if (!key || !env[key]) return {};
  const baseUrl =
    env[`${provider.toUpperCase().replaceAll("-", "_")}_BASE_URL`];
  return {
    [provider]: {
      settings: {
        [key === "ANTHROPIC_AUTH_TOKEN" ? "authToken" : "apiKey"]:
          `{env:${key}}`,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        ...(provider === "amazon-bedrock" ? { region: env.AWS_REGION } : {}),
      },
    },
  };
}
export function providerProbe(
  provider: string,
  settings: Record<string, Json>,
  secret: string,
): { url: string; headers: Record<string, string> } | undefined {
  const validated = modelProviderSettings(provider, settings);
  // Bedrock Converse has no models route; a model invocation would incur usage.
  if (provider === "amazon-bedrock") return undefined;
  const defaults: Record<string, string> = {
    openai: "https://api.openai.com/v1",
    anthropic: "https://api.anthropic.com/v1",
    openrouter: "https://openrouter.ai/api/v1",
  };
  return {
    url: `${String(validated.baseUrl ?? defaults[provider]).replace(/\/$/, "")}/models`,
    headers: {
      ...(provider === "anthropic" && validated.authMode !== "bearer"
        ? { "x-api-key": secret }
        : { authorization: `Bearer ${secret}` }),
      ...(provider === "anthropic"
        ? { "anthropic-version": "2023-06-01" }
        : {}),
    },
  };
}

const catalogId = modelIdSchema.regex(/^\S+$/);
const catalogPage = z.object({
  error: z.null().optional(),
  data: z.array(
    z.object({
      id: catalogId,
      name: z.string().nullish(),
      display_name: z.string().nullish(),
    }),
  ),
});
const anthropicPage = catalogPage.extend({
  has_more: z.boolean().optional(),
  last_id: catalogId.nullish(),
});

export async function testModelConnection(
  provider: string,
  settings: Record<string, Json>,
  key: string,
): ReturnType<RuntimePort["testConnection"]> {
  const probe = providerProbe(provider, settings, key);
  if (!probe)
    return {
      ok: true,
      message:
        "Bedrock configuration is valid. The runtime endpoint does not offer model discovery; enter a model ID. Credentials are verified only when a run invokes that model.",
      resources: {
        models: [],
        modelDiscovery: "unavailable",
        credentialsVerified: false,
      },
    };
  const signal = AbortSignal.timeout(20_000);
  const models: { id: string; name: string; provider: string }[] = [];
  const cursors = new Set<string>();
  const url = new URL(probe.url);
  let remaining = 4 * 1024 * 1024;
  const invalid = {
    ok: false,
    message: "The provider returned an invalid or incomplete model catalog.",
  };
  // Keep all pages on the configured gateway, under one deadline and byte limit.
  for (;;) {
    const response = await fetch(url.href, {
      redirect: "error",
      headers: probe.headers,
      signal,
    }).catch(() => undefined);
    if (!response)
      return {
        ok: false,
        message:
          "Could not reach the provider. Check the endpoint and credential format.",
      };
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        message: `The provider rejected the request (HTTP ${response.status}).`,
      };
    }
    if (!response.body) return invalid;
    const chunks: Uint8Array[] = [];
    let data: unknown;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        remaining -= value.byteLength;
        if (remaining < 0) {
          await reader.cancel();
          return { ok: false, message: "The model catalog exceeds 4 MiB." };
        }
        chunks.push(value);
      }
      data = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
    } catch {
      // Transport and parser diagnostics can contain credentials.
      return invalid;
    }
    const parsed = (
      provider === "anthropic" ? anthropicPage : catalogPage
    ).safeParse(data);
    if (!parsed.success) return invalid;
    const page: z.infer<typeof anthropicPage> = parsed.data;
    for (const { id, name, display_name } of page.data) {
      if (containsCredential([id, name, display_name], [key])) return invalid;
      models.push({ id, name: name ?? display_name ?? id, provider });
    }
    if (!page.has_more) break;
    const cursor = page.last_id;
    if (
      !cursor ||
      cursor !== page.data.at(-1)?.id ||
      cursors.has(cursor) ||
      cursors.size >= 20
    )
      return invalid;
    cursors.add(cursor);
    url.searchParams.set("after_id", cursor);
  }
  return {
    ok: true,
    message: "The provider accepted the credentials.",
    resources: { models },
  };
}
