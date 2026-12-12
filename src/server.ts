import { createServer, type IncomingMessage } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import {
  resolve,
  extname,
  dirname,
  sep,
  relative,
  isAbsolute,
  basename,
} from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ignoreOverride, zodToJsonSchema } from "zod-to-json-schema";
import {
  commandSchemas,
  evaluatorColumnKey,
  jsonSchema,
  canonicalLaunchSchema,
  externalTimeoutSchema,
} from "./contracts.js";
import { ExactJsonError, parseExactJson } from "./contracts/json-numbers.js";
import { decodeUtf8, MAX_COMMAND_BYTES } from "./contracts/command-input.js";
import {
  createApplication,
  type Application,
} from "./application/application.js";
import { AppError, errorMessage } from "./domain/errors.js";
import { createRuntime } from "./runtime/index.js";

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const evaluatorColumnName = evaluatorColumnKey.innerType();
const discovery = {
  name: "Agent Evaluation Harness",
  version: 1,
  operations: Object.entries(commandSchemas).map(([name, schema]) => ({
    name,
    inputSchema: zodToJsonSchema(schema, {
      $refStrategy: "none",
      postProcess: (result, def) => {
        if (!result) return result;
        // Project the application launch checks only onto the explicit target branch.
        if (def === canonicalLaunchSchema._def) {
          const external = {
            properties: {
              target: { properties: { kind: { const: "external" } } },
            },
          };
          if (name === "research.launch") return { ...result, not: external };
          return {
            ...result,
            if: external,
            then: {
              properties: {
                limits: {
                  properties: {
                    timeoutMs: {
                      minimum: externalTimeoutSchema.minValue!,
                      maximum: externalTimeoutSchema.maxValue!,
                    },
                  },
                },
              },
            },
          };
        }
        // The converter cannot infer comparison constraints from Zod refinements.
        if (
          def === commandSchemas["runs.compare"]._def &&
          "properties" in result
        )
          return {
            ...result,
            properties: {
              ...result.properties,
              runIds: { ...result.properties.runIds!, uniqueItems: true },
            },
            not: { required: ["expectedPassIds", "evaluatorRevisionId"] },
          };
        // An outer optional skips its inner default when an override is omitted.
        if (
          "typeName" in def &&
          def.typeName === z.ZodFirstPartyTypeKind.ZodOptional &&
          "default" in result
        ) {
          const { default: _unused, ...schema } = result;
          return schema;
        }
        // The converter omits propertyNames for transformed record keys.
        if ("keyType" in def && def.keyType === evaluatorColumnKey)
          return {
            ...result,
            propertyNames: {
              minLength: evaluatorColumnName.minLength!,
              maxLength: evaluatorColumnName.maxLength!,
            },
          };
        return result;
      },
      // JSON already restricts the contents of nested arrays and objects.
      override: (def) =>
        def === jsonSchema._def
          ? {
              anyOf: [
                { type: "null" },
                { type: "boolean" },
                { type: "number" },
                { type: "string" },
                { type: "array", items: {} },
                { type: "object", additionalProperties: {} },
              ],
            }
          : ignoreOverride,
    }),
  })),
};

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    throw new AppError("invalid_input", "Invalid URL encoding.");
  }
}

async function webFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return undefined;
    throw new AppError(
      "internal_error",
      "Unable to read the requested web file.",
    );
  }
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk as Buffer);
    if (size > MAX_COMMAND_BYTES)
      throw new AppError("body_limit", "Request exceeds the 8 MB limit.");
    chunks.push(Buffer.from(chunk as Buffer));
  }
  try {
    return parseExactJson(decodeUtf8(Buffer.concat(chunks)) || "{}");
  } catch (error) {
    throw new AppError(
      "invalid_input",
      error instanceof ExactJsonError
        ? error.message
        : "Request body must be valid UTF-8 JSON.",
    );
  }
}
// Resolve aliases even when the workspace or the first build does not exist yet.
async function physicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path)
      throw error;
    return resolve(await physicalPath(parent), basename(path));
  }
}

function containsDirectory(root: string, path: string) {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

export async function startServer(
  options: {
    application?: Application;
    dataDirectory?: string;
    port?: number;
    host?: string;
  } = {},
) {
  const host = options.host ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host))
    throw new AppError(
      "invalid_input",
      "The local engine must bind to a loopback address.",
    );
  const dataDirectory = resolve(
    options.dataDirectory ?? process.env.AEH_DATA_DIRECTORY ?? ".aeh",
  );
  const webDirectory = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "web-dist",
  );
  if (
    !options.application &&
    (containsDirectory(webDirectory, dataDirectory) ||
      containsDirectory(
        await physicalPath(webDirectory),
        await physicalPath(dataDirectory),
      ))
  )
    throw new AppError(
      "invalid_input",
      "Move the workspace outside web-dist and set AEH_DATA_DIRECTORY to the new location before starting the engine.",
    );
  const application =
    options.application ??
    (await createApplication({
      dataDirectory,
      runtime: await createRuntime({ stateDirectory: dataDirectory }),
    }));
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "no-store");
      const hostHeader = request.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(hostHeader))
        throw new AppError(
          "forbidden",
          "This server accepts local requests only.",
        );
      if (request.headers.origin) {
        let origin: URL;
        try {
          origin = new URL(request.headers.origin);
        } catch {
          throw new AppError("forbidden", "Invalid request origin.");
        }
        const ownOrigin = `http://${hostHeader}`;
        const development = [
          "http://127.0.0.1:5181",
          "http://localhost:5181",
        ].includes(origin.origin);
        if (origin.origin !== ownOrigin && !development)
          throw new AppError(
            "forbidden",
            "Cross-origin requests are not allowed.",
          );
        response.setHeader("Access-Control-Allow-Origin", origin.origin);
        response.setHeader("Vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        response.end();
        return;
      }
      const url = new URL(request.url ?? "/", `http://${hostHeader}`);
      const path = decodePath(url.pathname);
      const events = /^\/api\/runs\/([^/]+)\/events$/.exec(path);
      let result: unknown;
      if (request.method === "GET" && path === "/api/build") {
        const build = await readFile(
          resolve(webDirectory, "build.json"),
          "utf8",
        )
          .then((value) => JSON.parse(value) as { buildId: string })
          .catch(() => ({ buildId: "development" }));
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ ...build, processId: process.pid }));
        return;
      }
      if (request.method === "GET" && path === "/api/discovery")
        result = discovery;
      else if (request.method === "GET" && path === "/api/state")
        result = await application.execute("workspace.get", {});
      else if (request.method === "POST" && path.startsWith("/api/commands/"))
        result = await application.execute(
          path.slice("/api/commands/".length),
          await body(request),
        );
      else if (request.method === "GET" && events)
        result = await application.execute("runs.events", {
          runId: events[1]!,
          cursor: Number(url.searchParams.get("cursor") ?? 0),
        });
      else if (path.startsWith("/api/"))
        throw new AppError("not_found", "API endpoint not found.");
      else if (request.method === "GET") {
        const requested = resolve(
          webDirectory,
          `.${path === "/" ? "/index.html" : path}`,
        );
        if (
          requested !== webDirectory &&
          !requested.startsWith(webDirectory + sep)
        )
          throw new AppError("forbidden", "Invalid file path.");
        let bytes = await webFile(requested);
        if (!bytes && path !== "/" && path !== "/index.html") {
          if (extname(requested) || path.startsWith("/assets/"))
            throw new AppError("not_found", "Web asset not found.");
          bytes = await webFile(resolve(webDirectory, "index.html"));
        }
        if (!bytes) {
          response.writeHead(503, { "Content-Type": "text/plain" });
          response.end(
            "Build the web app with npm run build, or open the Vite development server.",
          );
          return;
        }
        response.writeHead(200, {
          "Content-Type":
            mime[extname(requested)] ?? "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        });
        response.end(bytes);
        return;
      } else throw new AppError("not_found", "Endpoint not found.");
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify(result));
    })().catch((error: unknown) => {
      const code =
        error instanceof AppError
          ? error.code
          : error instanceof z.ZodError
            ? "invalid_input"
            : error &&
                typeof error === "object" &&
                "code" in error &&
                typeof error.code === "string"
              ? error.code
              : "internal_error";
      const status =
        code === "forbidden"
          ? 403
          : code === "not_found"
            ? 404
            : code === "internal_error"
              ? 500
              : code === "idempotency_conflict" || code === "invalid_state"
                ? 409
                : 400;
      if (!response.headersSent)
        response.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          ...(code === "body_limit" ? { Connection: "close" } : {}),
        });
      response.end(
        JSON.stringify({
          error: {
            code,
            message: errorMessage(error),
            ...(error instanceof z.ZodError ? { details: error.issues } : {}),
          },
        }),
      );
    });
  });
  try {
    await new Promise<void>((resolveListening, reject) => {
      server.once("error", reject);
      server.listen(
        options.port ?? Number(process.env.PORT ?? 4381),
        host,
        () => {
          server.off("error", reject);
          resolveListening();
        },
      );
    });
  } catch (error) {
    await application.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Server has no TCP address.");
  let shutdown: Promise<void> | undefined;
  async function close() {
    await new Promise<void>((resolveClose, reject) => {
      server.close((error) => (error ? reject(error) : resolveClose()));
      server.closeAllConnections();
    });
    await application.close();
  }
  return {
    server,
    url: `http://${host === "::1" ? "[::1]" : host}:${address.port}`,
    close() {
      return (shutdown ??= close());
    },
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const app = await startServer();
  process.stdout.write(`Agent Evaluation Harness: ${app.url}\n`);
  const close = () => {
    void app.close().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`${errorMessage(error)}\n`);
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
