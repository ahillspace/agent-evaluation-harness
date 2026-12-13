import {
  MODEL_PROVIDERS,
  bedrockRegionPattern,
  endpoint,
  modelProviderSettings,
  providerEnvironment,
} from "./model-providers.js";
import { validateHeaderValue } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { containsCredential } from "./credential-check.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { canonical } from "../contracts/canonical.js";
import {
  namedTableauTools,
  tableauProcessSettings,
} from "../contracts/tableau-settings.js";
import type {
  ConnectionBinding,
  ConnectionExpectation,
  ConnectionInput,
  ConnectionRecord,
  CredentialCleanup,
  Json,
  RuntimeCatalog,
} from "../contracts.js";
import { resolveCommand } from "./commands.js";
import {
  ConnectionStorage,
  type StoredConnection,
} from "./connection-storage.js";
import { SecretStoreError, type SecretStore } from "./secrets/store.js";

const tableauSettings = tableauProcessSettings.extend({
  server: endpoint,
  site: z.string().max(500).default(""),
  patName: z.string().min(1).max(500),
});
/** Stable public server name used by both execution and historical activity readers. */
export function connectionBridgeName(index: number): string {
  return `tableau${index || ""}`;
}

export interface McpBinding {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  tools: string[];
}

const nonempty = z.string().refine((value) => value.trim().length > 0);
const tableauCredential = z.object({ patValue: nonempty }).strict();
const apiCredential = z.object({ apiKey: nonempty }).strict();

// The opaque reference changes on rotation. No credential reads or changes to
// legacy records are needed to identify the version a client reviewed.
function revision(record: StoredConnection): string {
  return createHash("sha256").update(canonical(record)).digest("hex");
}

function requireRevision(expected?: string, current?: string) {
  if (expected !== undefined && current !== expected)
    throw Object.assign(
      new Error(
        "This connection changed or was deleted. Reopen it in Settings to review the current version before trying again.",
      ),
      { code: "invalid_state" },
    );
}

function validatedCredentials(
  provider: string,
  value: unknown,
): Record<string, string> {
  const parsed = (
    provider === "tableau" ? tableauCredential : apiCredential
  ).safeParse(value);
  if (!parsed.success)
    throw new SecretStoreError(
      "invalid",
      "Enter the required nonempty connection credential.",
    );
  if ("apiKey" in parsed.data) {
    try {
      validateHeaderValue("Authorization", parsed.data.apiKey);
    } catch {
      throw new SecretStoreError(
        "invalid",
        "Enter a valid single-line API credential.",
      );
    }
  }
  return parsed.data;
}

function tableauBinding(
  settings: Record<string, Json>,
  patValue: string,
  tools: string[],
  index: number,
): McpBinding {
  const parsed = tableauSettings.parse(settings);
  const command = resolveCommand(parsed.mcpCommand, parsed.mcpArgs);
  return {
    name: connectionBridgeName(index),
    command: command.executable,
    args: command.args,
    tools,
    env: {
      TRANSPORT: "stdio",
      AUTH: "pat",
      SERVER: parsed.server,
      SITE_NAME: parsed.site,
      PAT_NAME: parsed.patName,
      PAT_VALUE: patValue,
      ENABLE_MCP_SITE_SETTINGS: "false",
      PRODUCT_TELEMETRY_ENABLED: "false",
      DISABLE_LOG_MASKING: "false",
      ...(tools.length ? { INCLUDE_TOOLS: tools.join(",") } : {}),
    },
  };
}

export class MissingConnectionError extends Error {}

export class ConnectionService {
  private readonly storage: ConnectionStorage;
  private queue: Promise<void> = Promise.resolve();
  constructor(
    directory: string,
    private readonly secrets: SecretStore,
  ) {
    this.storage = new ConnectionStorage(directory);
  }
  providers(): RuntimeCatalog["connectionProviders"] {
    return [
      {
        id: "tableau",
        name: "Tableau MCP",
        kind: "tool",
        credentialFields: ["patValue"],
        settingsSchema: {
          type: "object",
          required: ["server", "patName"],
          properties: {
            server: { type: "string", title: "Server URL" },
            site: { type: "string", title: "Site content URL" },
            patName: { type: "string", title: "Token name" },
            mcpCommand: { type: "string", default: "npx" },
            mcpArgs: {
              type: "array",
              items: { type: "string" },
              default: ["-y", "@tableau/mcp-server@4.13.3"],
            },
          },
          additionalProperties: false,
        },
      },
      ...MODEL_PROVIDERS.map((id) => ({
        id,
        name:
          id === "amazon-bedrock"
            ? "Amazon Bedrock Converse"
            : `${id} model credentials`,
        kind: "model" as const,
        credentialFields: ["apiKey"],
        settingsSchema: {
          type: "object",
          ...(id === "amazon-bedrock" ? { required: ["region"] } : {}),
          properties: {
            baseUrl: { type: "string", title: "API endpoint (optional)" },
            authMode: {
              type: "string",
              enum:
                id === "amazon-bedrock" ? ["bearer"] : ["api-key", "bearer"],
            },
            ...(id === "amazon-bedrock"
              ? {
                  region: {
                    type: "string",
                    title: "AWS region",
                    pattern: bedrockRegionPattern.source,
                  },
                }
              : {}),
          },
          additionalProperties: false,
        } as Json,
      })),
      {
        id: "typesafe",
        name: "TypeSafe / Jev",
        kind: "judge",
        credentialFields: ["apiKey"],
        settingsSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
    ];
  }
  private async records(): Promise<StoredConnection[]> {
    return (await this.storage.read()).records;
  }
  private async configured(id: string) {
    const record = (await this.records()).find((item) => item.id === id);
    if (!record) throw new MissingConnectionError("Connection does not exist.");
    const connection = await this.public(record);
    if (!record.secretReference || !connection.hasCredentials)
      throw new Error(`Connection ${record.name} requires credentials.`);
    connection.settings = this.settings(record.provider, record.settings);
    return { connection, reference: record.secretReference };
  }
  private async readCredential(
    provider: string,
    reference: string,
  ): Promise<Record<string, string>> {
    const stored = await this.secrets.read(reference);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch {
      throw new SecretStoreError(
        "invalid",
        "The saved credential is invalid. Enter it again.",
      );
    }
    return validatedCredentials(provider, parsed);
  }
  private async public(record: StoredConnection): Promise<ConnectionRecord> {
    // Empty settings mean "use current settings" at freeze. Make the reviewed
    // default explicit for legacy HTTP model connections without rewriting them.
    const settings =
      !Object.keys(record.settings).length &&
      ["openai", "anthropic", "openrouter"].includes(record.provider)
        ? modelProviderSettings(record.provider, record.settings)
        : record.settings;
    return {
      id: record.id,
      revision: revision(record),
      name: record.name,
      provider: record.provider,
      settings,
      credentialFields: record.credentialFields,
      hasCredentials: Boolean(
        record.secretReference &&
        (await this.secrets.owns(record.secretReference)),
      ),
    };
  }
  async list(): Promise<ConnectionRecord[]> {
    return Promise.all(
      (await this.records()).map((record) => this.public(record)),
    );
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    // Keep only completion in the queue, never the last credential snapshot.
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  settings(
    provider: string,
    value: Record<string, Json>,
  ): Record<string, Json> {
    if (provider === "typesafe") return z.object({}).strict().parse(value);
    if (provider === "tableau") return tableauSettings.parse(value);
    if (MODEL_PROVIDERS.some((id) => id === provider))
      return modelProviderSettings(provider, value);
    throw new Error(`Unknown connection provider: ${provider}.`);
  }
  save(input: ConnectionInput): Promise<ConnectionRecord & CredentialCleanup> {
    return this.serialize(async () => {
      const file = await this.storage.read();
      const records = file.records;
      const existing = input.id
        ? records.find((record) => record.id === input.id)
        : undefined;
      requireRevision(input.expectedRevision, existing && revision(existing));
      if (input.id && !existing) throw new Error("Connection does not exist.");
      if (existing && existing.provider !== input.provider)
        throw new Error("A connection provider cannot change.");
      const settings = this.settings(input.provider, input.settings);
      const credentialFields =
        input.provider === "tableau" ? ["patValue"] : ["apiKey"];
      let secretReference = existing?.secretReference;
      const replacement =
        input.credentials && Object.keys(input.credentials).length
          ? validatedCredentials(input.provider, input.credentials)
          : undefined;
      const values = Object.values(replacement ?? {});
      // A copied record can return to the original workspace with its reference intact.
      if (
        existing &&
        secretReference &&
        !replacement &&
        !isDeepStrictEqual(
          settings,
          this.settings(existing.provider, existing.settings),
        )
      )
        throw new Error(
          "Enter the credential again to change connection settings.",
        );
      if (secretReference && (await this.secrets.owns(secretReference))) {
        const previous = await this.readCredential(
          input.provider,
          secretReference,
        ).catch((error: unknown) => {
          if (
            replacement &&
            error instanceof SecretStoreError &&
            (error.code === "missing" || error.code === "invalid")
          )
            return {};
          throw error;
        });
        values.push(...Object.values(previous));
      }
      if (containsCredential([input.name, settings], values))
        throw new Error(
          "Credentials cannot appear in public connection settings or names.",
        );
      if (replacement) {
        secretReference = await this.secrets.allocate();
        file.pendingDeletes.push(secretReference);
        await this.storage.write(file);
        await this.secrets.write(secretReference, JSON.stringify(replacement));
      }
      const record: StoredConnection = {
        id: existing?.id ?? randomUUID(),
        name: input.name,
        provider: input.provider,
        settings,
        credentialFields,
        hasCredentials: Boolean(secretReference),
        secretReference,
      };
      file.records = [
        ...records.filter((item) => item.id !== record.id),
        record,
      ];
      file.pendingDeletes = file.pendingDeletes.filter(
        (reference) => reference !== secretReference,
      );
      if (
        existing?.secretReference &&
        existing.secretReference !== secretReference
      )
        file.pendingDeletes.push(existing.secretReference);
      const saved = await this.public(record);
      return { ...saved, ...(await this.storage.publish(file, this.secrets)) };
    });
  }
  delete(id: string, expectedRevision?: string): Promise<CredentialCleanup> {
    return this.serialize(async () => {
      const file = await this.storage.read();
      const existing = file.records.find((item) => item.id === id);
      requireRevision(expectedRevision, existing && revision(existing));
      file.records = file.records.filter((item) => item.id !== id);
      if (existing?.secretReference)
        file.pendingDeletes.push(existing.secretReference);
      return this.storage.publish(file, this.secrets);
    });
  }
  snapshot(id: string, expected?: ConnectionExpectation) {
    // Keep the reference live until the credential is read. Provider work uses
    // this snapshot outside the queue.
    return this.serialize(async () => {
      const { connection, reference } = await this.configured(id);
      if (expected) {
        requireRevision(expected.revision, connection.revision);
        this.checkBinding(expected, connection);
      }
      const secrets = await this.readCredential(connection.provider, reference);
      return { connection, secrets };
    });
  }
  tableauProbe(
    connection: ConnectionRecord,
    secrets: Record<string, string>,
  ): McpBinding {
    return tableauBinding(connection.settings, secrets.patValue!, [], 0);
  }
  async credentials(id: string): Promise<Record<string, string>> {
    return (await this.snapshot(id)).secrets;
  }
  redactionSecrets(ids: string[]): Promise<string[]> {
    return this.serialize(async () => {
      const records = (await this.records()).filter((record) =>
        ids.includes(record.id),
      );
      const values = await Promise.all(
        records.map(async ({ provider, secretReference }) => {
          if (!secretReference || !(await this.secrets.owns(secretReference)))
            return [];
          return Object.values(
            await this.readCredential(provider, secretReference),
          );
        }),
      );
      return values.flat();
    });
  }
  private checkBinding(
    binding: ConnectionExpectation,
    connection: ConnectionRecord,
  ) {
    if (connection.provider !== binding.provider)
      throw new Error("Connection provider does not match its binding.");
    if (
      !isDeepStrictEqual(
        connection.settings,
        this.settings(binding.provider, binding.settings),
      )
    )
      throw new Error(
        "The connection settings changed. Review the current connection in Settings before trying again.",
      );
  }
  async freeze(binding: ConnectionBinding): Promise<ConnectionBinding> {
    const { connection } = await this.configured(binding.connectionId);
    const settings = Object.keys(binding.settings).length
      ? binding.settings
      : connection.settings;
    this.checkBinding({ ...binding, settings }, connection);
    return {
      connectionId: connection.id,
      provider: connection.provider,
      ...(binding.resourceId !== undefined
        ? { resourceId: binding.resourceId }
        : {}),
      settings: connection.settings,
      credentialFields: [...connection.credentialFields],
    };
  }
  async materialize(
    bindings: ConnectionBinding[],
    tools: string[],
  ): Promise<{
    mcp: McpBinding[];
    env: Record<string, string>;
    secrets: string[];
  }> {
    const mcp: McpBinding[] = [];
    const env: Record<string, string> = {};
    const secrets: string[] = [];
    for (const [index, binding] of bindings.entries()) {
      const { connection, secrets: credentials } = await this.snapshot(
        binding.connectionId,
        binding,
      );
      secrets.push(...Object.values(credentials));
      if (binding.provider === "tableau") {
        if (!tools.length) continue;
        mcp.push(
          tableauBinding(
            connection.settings,
            credentials.patValue!,
            namedTableauTools(tools),
            index,
          ),
        );
      } else {
        const values = providerEnvironment(
          connection.provider,
          connection.settings,
          credentials.apiKey!,
        );
        if (Object.keys(values).some((key) => env[key] !== undefined))
          throw new Error("Use one credential binding per model provider.");
        Object.assign(env, values);
      }
    }
    return { mcp, env, secrets };
  }
}
