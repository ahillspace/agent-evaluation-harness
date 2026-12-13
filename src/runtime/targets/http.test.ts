import {
  createServer,
  ClientRequest,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { httpTargetSchema } from "../../contracts/http-target.js";
import { executeHttpTarget } from "./http.js";
import { HttpTargetAdapter } from "./http-adapter.js";
import { buildHttpRequest, extractHttpAnswer } from "./http-mapping.js";
import { TargetRegistry } from "./registry.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});
async function endpoint(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return `http://127.0.0.1:${address.port}`;
}
const publicInput = {
  question: {
    id: "q",
    text: "Public question",
    tags: [],
    context: "Public context",
  },
  runId: "r",
  attemptId: "a",
  repetition: 1,
};
function input(url: string) {
  return {
    ...publicInput,
    configuration: httpTargetSchema.parse({ endpoint: url }),
    timeoutMs: 1000,
    maxOutputBytes: 100_000,
    signal: new AbortController().signal,
    onDispatch: async () => {},
    onEvent: () => {},
  };
}
function registryInput(url: string) {
  return {
    ...input(url),
    target: {
      kind: "external" as const,
      adapterId: "http",
      adapterVersion: 1,
      name: "fixture",
      configuration: { endpoint: url },
    },
    artifactDirectory: "unused",
    checkpoint: async () => {},
  };
}
describe("HTTP endpoint mapping", () => {
  it("projects only explicit public input and preserves typed values", () => {
    const configuration = httpTargetSchema.parse({
      endpoint: "https://example.com",
      body: { "a/b": { "~value": null }, id: null },
      bindings: [
        { pointer: "/a~1b/~0value", source: "context" },
        { pointer: "/id", source: "attemptId" },
      ],
    });
    expect(
      buildHttpRequest(configuration, {
        ...publicInput,
        question: { ...publicInput.question, expected: "SECRET" },
      } as typeof publicInput),
    ).toEqual({ "a/b": { "~value": "Public context" }, id: "a" });
  });
  it.each([null, false, 0, "", [], {}])(
    "preserves selected answer %j",
    (answer) => {
      expect(extractHttpAnswer({ answer }, "/answer")).toEqual(answer);
    },
  );
  it("rejects missing answers, unsafe pointers, and overlapping mappings", () => {
    expect(() => extractHttpAnswer({}, "/answer")).toThrow();
    expect(() =>
      httpTargetSchema.parse({
        endpoint: "https://example.com",
        answerPointer: "/__proto__",
      }),
    ).toThrow();
    expect(() =>
      httpTargetSchema.parse({
        endpoint: "https://example.com",
        body: { a: { b: null } },
        bindings: [
          { pointer: "/a", source: "context" },
          { pointer: "/a/b", source: "question" },
        ],
      }),
    ).toThrow();
  });
  it.each([
    "http://example.com",
    "https://user:secret@example.com",
    "https://example.com?token=secret",
    "file:///test",
  ])("rejects unsafe endpoint %s", (url) => {
    expect(() => httpTargetSchema.parse({ endpoint: url })).toThrow();
  });
});
describe("HTTP target invocation", () => {
  it("rejects invalid UTF-8 instead of grading a replacement character", async () => {
    const url = await endpoint((_request, response) => {
      response.end(
        Buffer.concat([
          Buffer.from('{"answer":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]),
      );
    });
    await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
      code: "invalid_json",
    });
  });
  it("checkpoints before dispatch and captures one typed response without cookies", async () => {
    let checkpoint = false;
    let calls = 0;
    const url = await endpoint((request, response) => {
      calls++;
      expect(checkpoint).toBe(true);
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers.authorization).toBe("Bearer test-secret");
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ answer: [{ count: 26 }] }));
    });
    const request = input(url);
    request.configuration.authentication = {
      kind: "bearer",
      credentialReference: "ref",
    };
    const result = await executeHttpTarget({
      ...request,
      credential: "test-secret",
      onDispatch: async () => {
        checkpoint = true;
      },
    });
    expect(result.answer).toEqual([{ count: 26 }]);
    expect(result.remoteCompletion).toBe("observed");
    expect(JSON.stringify(result)).not.toContain("test-secret");
    expect(calls).toBe(1);
  });
  it.each([202, 204, 302, 421, 429, 500])(
    "rejects status %i without retry",
    async (status) => {
      let calls = 0;
      const url = await endpoint((_request, response) => {
        calls++;
        response.writeHead(status, { Location: "/again" });
        response.end('{"answer":"x"}');
      });
      await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
        code: "http_error",
        remoteCompletion: "unknown",
        evidence: { httpStatus: status },
      });
      expect(calls).toBe(1);
    },
  );
  it("rejects an HTTP upgrade and releases the registry slot", async () => {
    let calls = 0;
    const url = await endpoint((_request, response) => {
      if (++calls === 1)
        response
          .writeHead(101, { Connection: "Upgrade", Upgrade: "example" })
          .flushHeaders();
      else response.end('{"answer":42}');
    });
    const adapter = new HttpTargetAdapter(
      async (target) => target,
      async () => undefined,
    );
    const registry = new TargetRegistry([adapter], 1);
    try {
      await expect(registry.invoke(registryInput(url))).rejects.toMatchObject({
        code: "http_error",
        remoteCompletion: "unknown",
        evidence: { httpStatus: 101 },
      });
      await expect(
        registry.invoke({ ...registryInput(url), attemptId: "next" }),
      ).resolves.toMatchObject({ answer: 42 });
      expect(calls).toBe(2);
    } finally {
      await registry.close();
    }
  }, 2000);
  it("bounds slow bodies and preserves uncertain remote completion", async () => {
    const url = await endpoint((_request, response) => {
      response.writeHead(200);
      response.write('{"answer":');
    });
    await expect(
      executeHttpTarget({ ...input(url), timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "timeout", remoteCompletion: "unknown" });
  });
  it.each(["late checkpoint", "late event", "failed event"])(
    "orders the checkpoint, POST and dispatch event with a %s",
    async (stall) => {
      const url = await endpoint((_request, response) => {
        response.end('{"answer":42}');
      });
      const end = vi.spyOn(ClientRequest.prototype, "end");
      const before = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(before);
      const events: string[] = [];
      let submittedAtCheckpoint = -1;
      let submittedAtEvent = -1;
      try {
        await expect(
          executeHttpTarget({
            ...input(url),
            async onDispatch() {
              submittedAtCheckpoint = end.mock.calls.length;
              if (stall === "late checkpoint")
                clock.mockReturnValue(before + 5000);
            },
            onEvent(event) {
              events.push(event.type);
              submittedAtEvent = end.mock.calls.length;
              if (stall === "failed event")
                throw new Error("Event write failed");
              clock.mockReturnValue(before + 5000);
            },
          }),
        ).rejects.toMatchObject({
          code: stall === "failed event" ? "transport_error" : "timeout",
          remoteCompletion:
            stall === "late checkpoint" ? "not-dispatched" : "unknown",
        });
        expect(submittedAtCheckpoint).toBe(0);
        if (stall === "late checkpoint") {
          expect(end).not.toHaveBeenCalled();
          expect(events).toEqual([]);
        } else {
          expect(submittedAtEvent).toBe(1);
          expect(end).toHaveBeenCalledTimes(1);
          expect(events).toEqual(["request.dispatched"]);
          expect(end.mock.instances[0]).toMatchObject({ destroyed: true });
        }
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
  it("checks elapsed time before reporting success even when timers cannot run", async () => {
    const now = performance.now();
    const events: string[] = [];
    const url = await endpoint((_request, response) => {
      vi.spyOn(performance, "now").mockReturnValue(now + 5000);
      response.end('{"answer":42}');
    });
    try {
      await expect(
        executeHttpTarget({
          ...input(url),
          onEvent: (event) => events.push(event.type),
        }),
      ).rejects.toMatchObject({ code: "timeout", remoteCompletion: "unknown" });
      expect(events).not.toContain("request.completed");
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("keeps the original invocation deadline through credential resolution", async () => {
    const now = performance.now();
    const calls = vi.fn();
    const url = await endpoint((_request, response) => {
      calls();
      response.end('{"answer":42}');
    });
    const adapter = new HttpTargetAdapter(
      async (target) => target,
      async () => {
        vi.spyOn(performance, "now").mockReturnValue(now + 5000);
        return undefined;
      },
    );
    const registry = new TargetRegistry([adapter], 1);
    try {
      await expect(registry.invoke(registryInput(url))).rejects.toMatchObject({
        code: "timeout",
        remoteCompletion: "not-dispatched",
      });
      expect(calls).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await registry.close();
    }
  });
  it.each([
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
  ] as const)(
    "reads complete %s and limits decompressed bytes",
    async (encoding, encode) => {
      const body = { answer: "a".repeat(2000) };
      const url = await endpoint((_request, response) => {
        response.setHeader("Content-Encoding", encoding);
        response.end(encode(JSON.stringify(body)));
      });
      await expect(executeHttpTarget(input(url))).resolves.toMatchObject(body);
      await expect(
        executeHttpTarget({ ...input(url), maxOutputBytes: 1024 }),
      ).rejects.toMatchObject({ code: "response_too_large" });
    },
  );
  it("rejects truncated gzip even when the decoded JSON and HTTP framing are complete", async () => {
    const body = gzipSync('{"answer":42}').subarray(0, -8);
    const url = await endpoint((_request, response) => {
      response.writeHead(200, {
        "Content-Encoding": "gzip",
        "Content-Length": body.length,
      });
      response.end(body);
    });
    await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
      remoteCompletion: "unknown",
      evidence: { httpStatus: 200 },
    });
  });
  it.each([
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
  ] as const)(
    "rejects data after a complete %s stream",
    async (encoding, encode) => {
      const first = encode('{"answer":42}');
      const second = encode('{"answer":43}');
      for (const split of [false, true]) {
        const url = await endpoint((_request, response) => {
          response.setHeader("Content-Encoding", encoding);
          if (split) {
            response.write(first);
            setImmediate(() => response.end("junk"));
          } else response.end(Buffer.concat([first, second]));
        });
        await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
          code: "protocol_error",
          evidence: { httpStatus: 200 },
        });
      }
    },
  );
  it.each([
    '{"answer":1,"answer":2}',
    String.raw`{"answer":1,"answe\u0072":2}`,
    '{"answer":[{"amount":1,"amount":2}]}',
  ])("rejects duplicate response members in %s", async (body) => {
    const url = await endpoint((_request, response) => response.end(body));
    await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
      code: "protocol_error",
      evidence: { httpStatus: 200 },
    });
  });
  it("distinguishes names in separate objects and ignores JSON inside strings", async () => {
    const answer = [
      { amount: 1 },
      { amount: 2, text: '{"amount":3,"amount":4}' },
    ];
    const url = await endpoint((_request, response) =>
      response.end(JSON.stringify({ answer })),
    );
    await expect(executeHttpTarget(input(url))).resolves.toMatchObject({
      answer,
    });
  });
  it.each(["1000000000000000.01", "9007199254740993", "1e-500", "1e400"])(
    "rejects a lossy JSON number %s",
    async (token) => {
      const url = await endpoint((_request, response) =>
        response.end('{"answer":[' + token + "]}"),
      );
      await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
        code: "invalid_json",
        message: expect.stringMatching(/precision|exact/i),
      });
    },
  );
  it("preserves ordinary decimals, equivalent exponents and exact strings", async () => {
    const url = await endpoint((_request, response) =>
      response.end(
        '{"answer":[-1.25,12.500e-1,1e+24,0.000,5e-324,"9007199254740993"]}',
      ),
    );
    await expect(executeHttpTarget(input(url))).resolves.toMatchObject({
      answer: [-1.25, 1.25, 1e24, 0, 5e-324, "9007199254740993"],
    });
  });
  it("accepts exact numbers with large zero padding or scale", async () => {
    const zeros = "0".repeat(2100);
    const url = await endpoint((_request, response) =>
      response.end(
        `{"answer":[0e1001,1.${zeros},-42${zeros}e-2100,0.${zeros}5e2101]}`,
      ),
    );
    await expect(executeHttpTarget(input(url))).resolves.toMatchObject({
      answer: [0, 1, -42, 5],
    });
  });
  it("rejects a significant digit beyond long zero padding", async () => {
    const url = await endpoint((_request, response) =>
      response.end(`{"answer":1.${"0".repeat(2100)}1}`),
    );
    await expect(executeHttpTarget(input(url))).rejects.toMatchObject({
      code: "invalid_json",
    });
  });
  it("omits oversized mapped requests and preserves only bounded failure details", async () => {
    let calls = 0;
    const url = await endpoint((_request, response) => {
      calls++;
      response.writeHead(500).end();
    });
    const invoke = (length: number) =>
      executeHttpTarget({
        ...input(url),
        question: { ...publicInput.question, text: "a".repeat(length) },
        maxOutputBytes: 1024,
      });
    const oversized = invoke(2000);
    await expect(oversized).rejects.toMatchObject({
      code: "request_too_large",
      remoteCompletion: "not-dispatched",
    });
    await expect(oversized).rejects.not.toHaveProperty("evidence.request");
    const rejected = invoke(900);
    await expect(rejected).rejects.toMatchObject({
      code: "http_error",
      evidence: { httpStatus: 500 },
    });
    await expect(rejected).rejects.not.toHaveProperty("evidence.request");
    expect(calls).toBe(1);
  });
  it.each(["bearer", "api-key"] as const)(
    "rejects whitespace-normalized %s credentials before dispatch",
    async (kind) => {
      let calls = 0;
      const url = await endpoint((_request, response) => {
        calls++;
        response.end('{"answer":"test-marker"}');
      });
      const request = input(url);
      request.configuration.authentication =
        kind === "bearer"
          ? { kind, credentialReference: "ref" }
          : { kind, header: "X-Token", credentialReference: "ref" };
      await expect(
        executeHttpTarget({ ...request, credential: "test-marker " }),
      ).rejects.toMatchObject({
        code: "credentials_unavailable",
        remoteCompletion: "not-dispatched",
      });
      expect(calls).toBe(0);
    },
  );
  it("bounds decoded response bodies", async () => {
    const url = await endpoint((_request, response) => {
      response.end(JSON.stringify({ answer: "x".repeat(2000) }));
    });
    await expect(
      executeHttpTarget({ ...input(url), maxOutputBytes: 1000 }),
    ).rejects.toMatchObject({ code: "response_too_large" });
  });
  it("rejects credential echoes instead of grading a redacted answer", async () => {
    const url = await endpoint((_request, response) => {
      response.end('{"answer":"test-secret"}');
    });
    await expect(
      executeHttpTarget({ ...input(url), credential: "test-secret" }),
    ).rejects.toMatchObject({ code: "credential_leak" });
  });
  it("never dispatches an already canceled request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      executeHttpTarget({
        ...input("https://example.com"),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      code: "interrupted",
      remoteCompletion: "not-dispatched",
    });
  });
  it("rejects escaped credential echoes", async () => {
    const url = await endpoint((_request, response) => {
      response.end('{"answer":"test-\\u0073ecret"}');
    });
    await expect(
      executeHttpTarget({ ...input(url), credential: "test-secret" }),
    ).rejects.toMatchObject({ code: "credential_leak" });
  });
  it("rejects malformed JSON and missing fields separately", async () => {
    const malformed = await endpoint((_request, response) => {
      response.end("invalid");
    });
    await expect(executeHttpTarget(input(malformed))).rejects.toMatchObject({
      code: "invalid_json",
    });
    const missing = await endpoint((_request, response) => {
      response.end("{}");
    });
    await expect(executeHttpTarget(input(missing))).rejects.toMatchObject({
      code: "answer_missing",
    });
  });
  it("does not send credentials configured as ordinary headers", async () => {
    const request = input("https://example.com");
    request.configuration.headers = { "X-Anything": "test-secret" };
    await expect(
      executeHttpTarget({ ...request, credential: "test-secret" }),
    ).rejects.toMatchObject({
      code: "credential_leak",
      remoteCompletion: "not-dispatched",
    });
  });
});
