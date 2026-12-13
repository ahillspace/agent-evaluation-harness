import { createServer, type ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { jevHttp } from "./jev-http.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture(
  reply: (response: ServerResponse, call: number) => void,
) {
  let calls = 0;
  const requests: Array<{
    url: string;
    authorization?: string;
    longContext?: string;
    body: unknown;
  }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    requests.push({
      url: request.url!,
      authorization: request.headers.authorization,
      longContext: request.headers["typesafe-danger-zone-long-context"] as
        string | undefined,
      body: body ? JSON.parse(body) : null,
    });
    reply(response, ++calls);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1/systemone`,
    requests,
  };
}
const invoke = (endpoint: string, extra = {}) =>
  jevHttp({
    endpoint,
    apiKey: "fixture-secret",
    request: {
      model: "jev-1.13.0",
      state: { marker: "whole trace" },
      questions: {},
    },
    signal: new AbortController().signal,
    timeoutMs: 2000,
    ...extra,
  });

it("sends bearer JSON and preserves redacted raw response and request ID", async () => {
  const server = await fixture((response) =>
    response.writeHead(200, { "x-request-id": "request-1" }).end(
      JSON.stringify({
        model: "jev-1.13.0",
        echo: "fixture-secret",
        usage: { input_tokens: 123, output_tokens: 4 },
      }),
    ),
  );
  const result = await invoke(server.endpoint);
  expect(server.requests[0]).toMatchObject({
    authorization: "Bearer fixture-secret",
    body: { state: { marker: "whole trace" } },
  });
  expect(result.requestId).toBe("request-1");
  expect(result.response).toHaveProperty("echo", "[REDACTED]");
  expect(result.usage).toEqual({
    inputTokens: 123,
    outputTokens: 4,
    costUsd: 0.000005166,
  });
  expect(JSON.stringify(result)).not.toContain("fixture-secret");
});
it("retries only explicit rejected overloads and retains every response", async () => {
  const server = await fixture((response, call) =>
    response
      .writeHead(call < 3 ? 429 : 200, { "retry-after": "0" })
      .end(
        JSON.stringify({ call, usage: { input_tokens: 10, output_tokens: 2 } }),
      ),
  );
  const result = await invoke(server.endpoint);
  expect(server.requests).toHaveLength(3);
  expect(result.attempts.map((attempt) => attempt.status)).toEqual([
    429, 429, 200,
  ]);
  expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 6 });
  const ambiguous = await fixture((response) =>
    response.writeHead(500).end("{}"),
  );
  await expect(invoke(ambiguous.endpoint)).rejects.toMatchObject({
    code: "provider_failure",
  });
  expect(ambiguous.requests).toHaveLength(1);
});
it("keeps 422 capacity errors and invalid JSON provenance without retrying", async () => {
  const capacity = await fixture((response) =>
    response.writeHead(422).end('{"detail":"context exceeds capacity"}'),
  );
  await expect(invoke(capacity.endpoint)).rejects.toMatchObject({
    code: "capacity_exceeded",
    response: { detail: "context exceeds capacity" },
  });
  expect(capacity.requests).toHaveLength(1);
  const invalid = await fixture((response) =>
    response.writeHead(422).end('{"detail":"Missing model field"}'),
  );
  await expect(invoke(invalid.endpoint)).rejects.toMatchObject({
    code: "invalid_request",
  });
  const malformed = await fixture((response) =>
    response.end("not JSON fixture-secret"),
  );
  await expect(invoke(malformed.endpoint)).rejects.toMatchObject({
    code: "invalid_provider_response",
    response: "not JSON [REDACTED]",
  });
});
it.each([
  {
    error: {
      code: "max_tokens_exceeded",
      message: "The state exceeds 32000 tokens.",
    },
  },
  {
    detail: {
      error_type: "max_tokens_exceeded",
      message: "The state exceeds 32000 tokens.",
    },
  },
])(
  "records HTTP 400 max_tokens_exceeded as an unjudged token limit without truncating or retrying: %j",
  async (body) => {
    const server = await fixture((response) =>
      response
        .writeHead(400, { "x-request-id": "oversized-fixture" })
        .end(JSON.stringify(body)),
    );
    await expect(invoke(server.endpoint)).rejects.toMatchObject({
      code: "token_limit_exceeded",
      httpStatus: 400,
      response: body,
      requestId: "oversized-fixture",
      request: { state: { marker: "whole trace" } },
      attempts: [{ status: 400, response: body }],
    });
    expect(server.requests).toHaveLength(1);
  },
);
it("bounds response streams and honors cancellation and a shared retry deadline", async () => {
  const huge = await fixture((response) => response.end("x".repeat(2000)));
  await expect(
    invoke(huge.endpoint, { maxResponseBytes: 1000 }),
  ).rejects.toMatchObject({ code: "response_too_large" });
  const waiting = await fixture((response) =>
    response.writeHead(429, { "retry-after": "10" }).end("{}"),
  );
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(deadline.signal);
  try {
    await expect(
      invoke(waiting.endpoint, {
        timeoutMs: 40,
        onRetry: () => queueMicrotask(() => deadline.abort()),
      }),
    ).rejects.toMatchObject({ code: "timeout", attempts: [{ status: 429 }] });
    expect(timeout).toHaveBeenCalledWith(40);
  } finally {
    timeout.mockRestore();
  }
  expect(waiting.requests).toHaveLength(1);
  const controller = new AbortController();
  controller.abort();
  await expect(
    invoke(waiting.endpoint, { signal: controller.signal }),
  ).rejects.toMatchObject({ code: "interrupted" });
  expect(waiting.requests).toHaveLength(1);
});
it("retries an explicit token rejection once with expanded context and preserves the exact comparison", async () => {
  const server = await fixture((response, call) =>
    response
      .writeHead(call === 1 ? 400 : 200)
      .end(
        JSON.stringify(
          call === 1
            ? { error: { code: "max_tokens_exceeded" } }
            : { usage: { input_tokens: 40000, output_tokens: 2 } },
        ),
      ),
  );
  const result = await invoke(server.endpoint, { retryWithLongContext: true });
  expect(server.requests).toHaveLength(2);
  expect(server.requests[0]?.longContext).toBeUndefined();
  expect(server.requests[1]?.longContext).toBe("true");
  expect(server.requests[1]?.body).toEqual(server.requests[0]?.body);
  expect(result.attempts.map((a) => [a.status, a.contextWindow])).toEqual([
    [400, "standard"],
    [200, "long"],
  ]);
  expect(result.contextWindow).toBe("long");
  expect(result.usage).toEqual({ inputTokens: 40000, outputTokens: 2 });
});
it("bounds expanded-context rejection and never upgrades ambiguous provider failures", async () => {
  const rejected = await fixture((response) =>
    response
      .writeHead(400)
      .end(JSON.stringify({ error: { code: "max_tokens_exceeded" } })),
  );
  await expect(
    invoke(rejected.endpoint, { retryWithLongContext: true }),
  ).rejects.toMatchObject({
    code: "token_limit_exceeded",
    contextWindow: "long",
  });
  expect(rejected.requests).toHaveLength(2);
  const ambiguous = await fixture((response) =>
    response.writeHead(500).end("{}"),
  );
  await expect(
    invoke(ambiguous.endpoint, { retryWithLongContext: true }),
  ).rejects.toMatchObject({ code: "provider_failure" });
  expect(ambiguous.requests).toHaveLength(1);
  expect(ambiguous.requests[0]?.longContext).toBeUndefined();
});
it("shares bounded overload retries across standard and expanded context", async () => {
  const server = await fixture((response, call) => {
    const status = call === 1 || call === 3 ? 429 : call === 2 ? 400 : 200;
    response
      .writeHead(status, { "retry-after": "0" })
      .end(
        JSON.stringify(
          status === 400
            ? { error: { code: "max_tokens_exceeded" } }
            : status === 200
              ? { usage: { input_tokens: 40000, output_tokens: 2 } }
              : {},
        ),
      );
  });
  const result = await invoke(server.endpoint, { retryWithLongContext: true });
  expect(server.requests).toHaveLength(4);
  expect(server.requests.map((r) => r.longContext)).toEqual([
    undefined,
    undefined,
    "true",
    "true",
  ]);
  expect(result.usage).toEqual({ inputTokens: 40000, outputTokens: 2 });
});
it("does not follow redirects carrying credentials", async () => {
  const server = await fixture((response) =>
    response.writeHead(307, { location: "/stolen" }).end("{}"),
  );
  await expect(invoke(server.endpoint)).rejects.toMatchObject({
    code: "provider_failure",
  });
  expect(server.requests).toHaveLength(1);
});
it.each(["network", "missing_usage"])(
  "does not hide unknown final usage behind reported retry usage (%s)",
  async (failure) => {
    const server = await fixture((response, call) => {
      if (call === 1)
        response
          .writeHead(429, { "retry-after": "0" })
          .end(
            JSON.stringify({ usage: { input_tokens: 15, output_tokens: 2 } }),
          );
      else if (failure === "network") response.destroy();
      else response.end("{}");
    });
    if (failure === "network") {
      await expect(invoke(server.endpoint)).rejects.toMatchObject({
        usage: undefined,
        attempts: [{ status: 429, response: { usage: { input_tokens: 15 } } }],
      });
    } else {
      const result = await invoke(server.endpoint);
      expect(result.usage).toBeUndefined();
      expect(result.attempts).toHaveLength(2);
    }
  },
);

it.each([
  [200, '{"answer":{"choice":"incorrect","choice":"acceptable"}}'],
  [
    200,
    '{"usage":{"input_tokens":53,"input_\\u0074okens":0,"output_tokens":2}}',
  ],
  [400, '{"error":{"code":"other","code":"max_tokens_exceeded"}}'],
  [429, '{"code":"busy","code":"other"}'],
] as const)(
  "preserves ambiguous HTTP %i responses without grading, charging known usage or retrying %s",
  async (status, body) => {
    const server = await fixture((response) =>
      response.writeHead(status, { "retry-after": "0" }).end(body),
    );
    await expect(
      invoke(server.endpoint, { retryWithLongContext: true }),
    ).rejects.toMatchObject({
      code: "invalid_provider_response",
      response: body,
      attempts: [{ status, response: body }],
      usage: undefined,
    });
    expect(server.requests).toHaveLength(1);
  },
);

it("redacts both occurrences of credentials in ambiguous responses", async () => {
  const server = await fixture((response) =>
    response.end('{"echo":"fixture-secret","echo":"fixture-\\u0073ecret"}'),
  );
  await expect(invoke(server.endpoint)).rejects.toMatchObject({
    code: "invalid_provider_response",
    response: '{"echo":"[REDACTED]","echo":"[REDACTED]"}',
  });
});

it.each([
  [{ detail: "Input must be less than 8192 tokens" }, "capacity_exceeded"],
  [{ detail: "This model accepts up to 8192 tokens" }, "capacity_exceeded"],
  [
    { detail: [{ msg: "Input must be at most 8192 tokens" }] },
    "capacity_exceeded",
  ],
  [
    {
      error: {
        message:
          "This model’s maximum context length is 8192 tokens. You requested 9000 tokens.",
      },
    },
    "capacity_exceeded",
  ],
  [{ message: "Input is limited to 8,192 tokens." }, "capacity_exceeded"],
  [{ detail: "The token limit is 8192." }, "capacity_exceeded"],
  [{ detail: "The prompt is too long." }, "capacity_exceeded"],
  [
    {
      detail: [
        {
          msg: "Field required",
          loc: ["body", "model"],
          input: { message: "Input must be at most 8192 tokens" },
        },
      ],
    },
    "invalid_request",
  ],
  [
    {
      detail: [
        {
          type: "string_too_long",
          msg: "Model name must be at most 64 characters",
        },
      ],
    },
    "invalid_request",
  ],
  [{ detail: "Model name exceeds maximum length" }, "invalid_request"],
  [{ detail: "Missing max_tokens field" }, "invalid_request"],
  [{ detail: "Expected an integer for input_tokens" }, "invalid_request"],
  [{ detail: "You requested 9000 tokens." }, "invalid_request"],
  ...[
    "Model name is too long, request token count exceeds 8192",
    "Too many tokens in the request",
    "Too many tokens in prompt",
    "Model name is invalid. Too many tokens.",
    "Model name is invalid while input exceeds 8192 tokens",
    "The token limit: 8192",
    "The input contains too many tokens",
    "The prompt uses too many tokens",
    "The model supports up to 8192 tokens",
    "The token limit has been exceeded",
    "The input token count exceeds 8192",
    "The input is too long, maximum of 8192 tokens",
    "The input is invalid, maximum of 8192 tokens",
    "Model name is too long, input exceeds 8192 tokens",
    "Input exceeds 8192 tokens, model name is too long",
    "Token count exceeds 8192",
    "Input exceeds the limit of 8192 tokens",
    "Input length exceeds the allowed number of tokens",
    "The model’s context window has been exceeded",
    "Request exceeds available context",
    "Input has too many tokens",
    "Model name is too long and input exceeds the context window",
    "Model name has too many tokens. Input exceeds the token limit of 8192.",
    "Input exceeds 8192 tokens",
    "Input tokens must be at most 8192 tokens",
    "Input exceeds the model's context window",
    "Request exceeds the token limit",
    "The context window was exceeded",
    "Input must be less than 8192 tokens",
    "Maximum number of tokens is 8192",
    "The maximum is 8192 tokens",
    "This model accepts up to 8192 tokens",
    "Input exceeds the maximum length of 8192 characters",
    "Your request exceeded the length limit of 8192 bytes",
    "The prompt must contain fewer than 8192 tokens",
    "The request body exceeds 12,000 bytes",
    "Request entity too large",
    "Input must be at most 8192 characters",
  ].map((msg) => [{ detail: [{ msg }] }, "capacity_exceeded"] as const),
  ...[
    "Input field too many tokens",
    "Model name is too long, maximum number of tokens is 12",
    "Too many tokens in model name",
    "Too many tokens for the model name",
    "The request has 8192 tokens while model name exceeds 256 characters",
    "The request has 8192 tokens but the model name is too long.",
    "The request has 8192 tokens because model name exceeds 256 characters",
    "The maximum is 12 tokens for model name",
    "Model name accepts up to 12 tokens",
    "Model name up to 12 tokens",
    "Model name supports up to 12 tokens",
    "Request contains 8192 tokens while model name exceeds the limit",
    "Model name is too long, maximum of 12 tokens",
    "Model name is too long, token limit is 12",
    "Model name has too many tokens",
    "Model name exceeds the token limit of 12",
    "Model name exceeds 128 characters (10 tokens)",
    "The request contains 8192 tokens but model name exceeds 256 characters",
    "The request has 8192 tokens but model name exceeds 256 characters",
    "Input is invalid, model name exceeds the token limit of 12",
    "Model name must be at most 12 tokens",
    "Model name exceeds the maximum length of 256 characters",
    "The request field model name exceeds 256 characters",
    "Input tokens were 8192",
    "Maximum number of classes is 8",
    "The request contains 8192 tokens",
    "Token count must be greater than 0",
    "Model name must be less than 256 characters",
    "The input field classifier is too long",
  ].map((message) => [{ message }, "invalid_request"] as const),
  [
    {
      detail: [
        {
          loc: ["body", "model"],
          msg: "Input should have at most 256 characters",
        },
      ],
    },
    "invalid_request",
  ],
  [
    { detail: [{ loc: ["body", "input"], msg: "Input exceeds 8192 bytes" }] },
    "capacity_exceeded",
  ],
  [
    {
      message: "Model name exceeds 256 characters. Input contains 8192 tokens.",
    },
    "invalid_request",
  ],
  ...[
    "Model name exceeds 128 characters (10 tokens)",
    "Model name must be at most 12 tokens",
    "Input should have at most 12 tokens",
  ].map(
    (msg) =>
      [
        { detail: [{ loc: ["body", "model"], msg }] },
        "invalid_request",
      ] as const,
  ),
  [
    {
      detail: [
        { loc: ["body", "model"], msg: "Model name must be at most 12 tokens" },
        { loc: ["body", "input"], msg: "Input exceeds 8192 tokens" },
      ],
    },
    "capacity_exceeded",
  ],
  ...[
    ["body", "tags", 0],
    ["body", "state", "expected", 0],
    ["body", "state", "input"],
  ].map(
    (loc) =>
      [
        { detail: [{ loc, msg: "Too many tokens" }] },
        "invalid_request",
      ] as const,
  ),
  [
    {
      detail: [
        {
          loc: ["body", "state", "input"],
          msg: "Input must be at most 12 tokens",
        },
      ],
    },
    "invalid_request",
  ],
  [
    { detail: [{ loc: ["body"], msg: "Too many tokens" }] },
    "capacity_exceeded",
  ],
  [
    { detail: [{ loc: ["body", "input"], msg: "Too many tokens" }] },
    "capacity_exceeded",
  ],
  [
    {
      detail: [
        { loc: ["body", "state", "expected", 0], msg: "Too many tokens" },
        { loc: ["body", "input"], msg: "Input exceeds 8192 tokens" },
      ],
    },
    "capacity_exceeded",
  ],
  ...(
    [
      [["body"], "capacity_exceeded"],
      [["body", "input"], "capacity_exceeded"],
      [["body", "model"], "invalid_request"],
      [["body", "state", "expected", 0], "invalid_request"],
    ] as const
  ).flatMap(([loc, expected]) =>
    ["code", "error_type", "type"].map(
      (key) =>
        [
          { detail: [{ loc, [key]: "max_tokens_exceeded" }] },
          expected,
        ] as const,
    ),
  ),
  [{}, "invalid_request"],
  [{ detail: "Missing model field" }, "invalid_request"],
  [{ error: { message: "Unknown classifier" } }, "invalid_request"],
  [{ detail: "Missing context field" }, "invalid_request"],
  [{ detail: "Input exceeds the context window" }, "capacity_exceeded"],
  [{ error: { message: "Too many tokens" } }, "capacity_exceeded"],
] as const)(
  "classifies 422 diagnostics independently of metering (%j)",
  async (diagnostic, code) => {
    const body = {
      ...diagnostic,
      usage: { input_tokens: 123, output_tokens: 4 },
    };
    const server = await fixture((response) =>
      response.writeHead(422).end(JSON.stringify(body)),
    );
    await expect(
      invoke(server.endpoint, { retryWithLongContext: true }),
    ).rejects.toMatchObject({
      code,
      response: body,
      attempts: [{ status: 422, response: body, contextWindow: "standard" }],
      usage: { inputTokens: 123, outputTokens: 4 },
    });
    expect(server.requests).toHaveLength(1);
  },
);
