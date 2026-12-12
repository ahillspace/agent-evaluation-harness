import { readFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { buffer, json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import {
  decodeUtf8,
  MAX_COMMAND_BYTES,
  serializeCommand,
} from "./contracts/command-input.js";
import { ExactJsonError, parseExactJson } from "./contracts/json-numbers.js";

// A saved assessment can legitimately take longer than fetch's header timeout.
// One HTTP request waits for the engine and never follows a redirect or retries.
async function callEngine(url: URL, body?: string): Promise<unknown> {
  function unconfirmed(cause: unknown): never {
    throw new Error(
      body === undefined
        ? "Could not read engine discovery. Check the local endpoint."
        : "Could not confirm the command result. Inspect saved work with workspace.get or runs.get before retrying.",
      { cause },
    );
  }
  const response = await new Promise<IncomingMessage>(
    (resolveResponse, reject) => {
      const options =
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
              },
            };
      request(url, options, resolveResponse).on("error", reject).end(body);
    },
  ).catch(unconfirmed);
  const status = response.statusCode!;
  if (status >= 300 && status < 400) {
    response.destroy();
    throw new Error("The local engine returned an unexpected redirect.");
  }
  const result = await json(response).catch(unconfirmed);
  if (status < 200 || status >= 300)
    throw Object.assign(new Error("Engine command failed."), {
      response: result,
    });
  return result;
}

export async function runCli(args: string[]): Promise<unknown> {
  let operation: string | undefined;
  let endpoint = process.env.AEH_URL ?? "http://127.0.0.1:4381";
  let body = "{}";
  let inputSet = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--url") {
      endpoint = args[++index] ?? "";
      continue;
    }
    if (arg === "--json" || arg === "--file" || arg === "--stdin") {
      if (inputSet)
        throw new Error(
          "Choose only one input source: --json, --file, or --stdin.",
        );
      inputSet = true;
      let raw: string;
      if (arg === "--stdin") {
        raw = decodeUtf8(await buffer(process.stdin));
      } else {
        const value = args[++index];
        if (!value) throw new Error(`${arg} requires a value.`);
        raw =
          arg === "--file"
            ? decodeUtf8(await readFile(value))
            : value.replace(/^\uFEFF/, "");
      }
      try {
        const input = parseExactJson(raw);
        // Keep compact numeric spellings and still accept larger files that fit after serialization.
        body =
          Buffer.byteLength(raw) <= MAX_COMMAND_BYTES
            ? raw
            : serializeCommand(input);
      } catch (error) {
        throw new Error(
          error instanceof ExactJsonError
            ? error.message
            : "Input must be valid JSON.",
        );
      }
      continue;
    }
    if (arg === "--help" || arg === "-h")
      return {
        usage:
          "node dist/cli.js <operation> [--json <JSON> | --file <path> | --stdin] [--url <local endpoint>]",
        discovery: "node dist/cli.js discover",
        examples: [
          "node dist/cli.js workspace.get",
          "node dist/cli.js runs.launch --file launch.json",
          "node dist/cli.js runs.control --file control.json",
        ],
      };
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    if (operation)
      throw new Error(
        "Specify one operation. Use discover to list operations.",
      );
    operation = arg;
  }
  if (!operation) operation = "discover";
  const url = new URL(endpoint);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.protocol !== "http:" ||
    url.username ||
    url.password
  )
    throw new Error("Use a local HTTP engine endpoint.");
  if (operation === "discover")
    return callEngine(new URL("/api/discovery", url));
  return callEngine(
    new URL(`/api/commands/${encodeURIComponent(operation)}`, url),
    body,
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    process.stdout.write(
      `${JSON.stringify(await runCli(process.argv.slice(2)))}\n`,
    );
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify(error && typeof error === "object" && "response" in error ? error.response : { error: { code: "cli_error", message: error instanceof Error ? error.message : String(error) } })}\n`,
    );
    process.exitCode = 1;
  }
}
