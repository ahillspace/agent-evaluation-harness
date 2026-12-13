import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

// Fetch can replay a POST on HTTP 421 even when redirects are disabled.
export function postOnce(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  dispatch?: { checkDeadline(): void; onSubmitted(): void },
) {
  const url = new URL(endpoint);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request(
      url,
      {
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Accept-Encoding": "gzip, deflate, br",
        },
        signal,
      },
      resolve,
    );
    outgoing.once("error", reject);
    // Node hands an upgraded socket to the caller instead of emitting a response.
    outgoing.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response);
    });
    try {
      dispatch?.checkDeadline();
      outgoing.end(body);
      dispatch?.onSubmitted();
    } catch (error) {
      outgoing.destroy();
      reject(error);
    }
  });
}

export async function readResponse(
  response: IncomingMessage,
  limit: number,
  signal: AbortSignal,
  failure: (
    code: "protocol_error" | "response_too_large",
    message: string,
  ) => Error,
) {
  const encoding =
    response.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
  const decoder =
    encoding === "gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : undefined;
  if (!decoder && encoding !== "identity") {
    response.destroy();
    throw failure(
      "protocol_error",
      "The endpoint returned an unsupported response encoding.",
    );
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit)
        return done(
          failure(
            "response_too_large",
            "The endpoint response exceeds its byte limit.",
          ),
        );
      chunks.push(chunk);
      done();
    },
  });
  // The default zlib finish mode requires a complete stream, including its trailer.
  if (decoder) {
    // Inflate and Brotli can finish successfully while ignoring a suffix.
    let encodedBytes = 0;
    response.on("data", (chunk: Buffer) => {
      encodedBytes += chunk.length;
    });
    await pipeline(response, decoder, sink, { signal });
    if (decoder.bytesWritten !== encodedBytes)
      throw failure(
        "protocol_error",
        "The compressed response contains trailing data.",
      );
  } else await pipeline(response, sink, { signal });
  return Buffer.concat(chunks, bytes);
}
