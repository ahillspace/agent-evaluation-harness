import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, vi } from "vitest";
import type { AgentConfig } from "../../src/contracts.js";

/** Exercise the real Converse transport with queued local gateway responses. */
export function bedrockGateway(agent: AgentConfig) {
  const converse = vi.fn<typeof fetch>();
  const server = createServer(async (request, response) => {
    try {
      const body = await text(request);
      const reply = await converse(request.url!, {
        body,
        method: request.method,
      });
      response.statusCode = reply.status;
      reply.headers.forEach((value, key) => response.setHeader(key, value));
      response.end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      response.destroy();
    }
  });
  beforeEach(async () => {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No gateway port");
    const binding = agent.connections.find(
      (value) => value.provider === "amazon-bedrock",
    )!;
    binding.settings.baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    converse.mockReset();
  });
  return converse;
}
