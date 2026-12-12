import { afterEach, expect, it, vi } from "vitest";
import {
  jevProfileSettingsSchema,
  type FrozenJevJudge,
  type JudgeEvidence,
} from "../contracts.js";
import { JevClassifier } from "./jev.js";

afterEach(() => vi.unstubAllGlobals());
const criteria = jevProfileSettingsSchema.parse({});
const connection = {
  connectionId: "key",
  provider: "typesafe",
  settings: {},
  credentialFields: ["apiKey"],
};
const configuration: FrozenJevJudge = {
  connection,
  model: "jev-1.13.0",
  profile: {
    id: "profile",
    bankId: "bank",
    number: 1,
    name: "Default",
    createdAt: "",
    settings: criteria,
    digest: "digest",
  },
};
const evidence: JudgeEvidence = {
  schemaVersion: 1,
  runId: "run",
  resultId: "result",
  attemptId: "attempt",
  repetition: 1,
  question: { id: "q", text: "How many?", tags: [] },
  expected: 42,
  referenceCriteria: { absoluteTolerance: 0, relativeTolerance: 0 },
  finalAnswer: 42,
  finalText: "42",
  publicAgent: {
    harness: "codex",
    model: "model",
    systemPrompt: "",
    tools: [],
    settings: {},
    connections: [],
  },
  startedAt: "",
  finishedAt: "",
  trace: {
    format: "provider_transcript",
    entries: [{ type: "tool", data: "complete trace marker" }],
  },
};
const make = () =>
  new JevClassifier({
    freeze: async () => connection,
    credentials: async () => ({ apiKey: "fixture-secret" }),
    redactionSecrets: async () => ["other-secret"],
  });
const response = () => ({
  model: "jev-1.13.0",
  answers: {
    answer: {
      type: "choice",
      choice: "acceptable",
      confidence: 0.73,
      probabilities: { acceptable: 0.8, incorrect: 0.2 },
    },
  },
  usage: { input_tokens: 1200, output_tokens: 52 },
});
const invoke = (judge: JevClassifier, overrides = {}) =>
  judge.evaluate({
    configuration,
    criteria,
    evidence,
    timeoutMs: 2000,
    signal: new AbortController().signal,
    onRequest: () => {},
    ...overrides,
  });

it("judges returned answers without requesting internal-activity checks", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(response())),
  );
  const result = await invoke(make(), {
    criteria: { ...criteria, evidenceRequirement: "answer" },
    evidence: {
      ...evidence,
      publicAgent: undefined,
      publicTarget: {
        kind: "external",
        adapterId: "http",
        adapterVersion: 1,
        name: "Endpoint",
        configuration: {},
      },
      observationLevel: "answer-only",
      trace: { format: "unavailable", entries: null },
    },
  });
  expect(result.request).not.toHaveProperty("state.trace");
  expect(result.request).not.toHaveProperty("state.publicTarget");
  expect(result.request).toHaveProperty("questions.answer");
  expect(result.request).not.toHaveProperty("questions.evidence");
  expect(result.request).not.toHaveProperty("questions.reference");
  expect(
    Object.keys(
      (result.request as { questions: { answer: { criteria: object } } })
        .questions.answer.criteria,
    ).sort(),
  ).toEqual(["acceptable", "incorrect"]);
  expect(result.checks).toHaveProperty("answer");
  expect(result.checks).not.toHaveProperty("evidence");
  expect(result.checks).not.toHaveProperty("reference");
});

it("sends only the question, answer key, submitted answer and grading rules, checkpointing the exact sanitized body", async () => {
  let checkpoint: unknown;
  const http = vi.fn(async (url: string, options: RequestInit) => {
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(JSON.parse(String(options.body))).toEqual(checkpoint);
    return Response.json(response());
  });
  vi.stubGlobal("fetch", http);
  const result = await invoke(make(), {
    evidence: {
      ...evidence,
      finalAnswer: "other-secret fixture-secret",
      finalText: "private explanation marker",
      publicAgent: {
        ...evidence.publicAgent!,
        systemPrompt: "private prompt marker",
      },
    },
    onRequest: (request: unknown) => {
      checkpoint = request;
    },
  });
  expect(result.request).toHaveProperty("state.question", evidence.question);
  expect(result.request).toHaveProperty("state.expected", evidence.expected);
  expect(result.request).toHaveProperty(
    "state.referenceCriteria",
    evidence.referenceCriteria,
  );
  expect(
    Object.keys((result.request as { state: object }).state).sort(),
  ).toEqual(
    ["question", "expected", "finalAnswer", "referenceCriteria"].sort(),
  );
  expect(
    Object.keys((result.request as { questions: object }).questions),
  ).toEqual(["answer"]);
  for (const marker of [
    "private explanation marker",
    "private prompt marker",
    "complete trace marker",
  ])
    expect(JSON.stringify(result.request)).not.toContain(marker);
  expect(JSON.stringify(result.request)).not.toContain("other-secret");
  expect(JSON.stringify(result.request)).not.toContain("fixture-secret");
  expect(result.checks.answer).toEqual({
    choice: "acceptable",
    confidence: 0.73,
    probabilities: {
      acceptable: 0.8,
      incorrect: 0.2,
    },
  });
  expect(result.usage).toMatchObject({ inputTokens: 1200, outputTokens: 52 });
  expect(result.response).toEqual(response());
  expect(http).toHaveBeenCalledTimes(1);
});
it("rejects oversized answer comparisons before HTTP without truncation", async () => {
  const http = vi.fn();
  vi.stubGlobal("fetch", http);
  await expect(
    invoke(make(), {
      evidence: {
        ...evidence,
        finalAnswer: "x".repeat(2_100_000),
      },
    }),
  ).rejects.toMatchObject({ code: "capacity_exceeded" });
  expect(http).not.toHaveBeenCalled();
});
it("does not send even oversized historical traces to Jev", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(response())),
  );
  const trace = {
    format: "provider_transcript" as const,
    entries: ["x".repeat(2_100_000)],
  };
  const result = await invoke(make(), { evidence: { ...evidence, trace } });
  expect(result.request).not.toHaveProperty("state.trace");
  expect(JSON.stringify(result.request).length).toBeLessThan(10_000);
});
it("uses local credential references for redaction without sending them as comparison evidence", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(response())),
  );
  const redactionSecrets = vi.fn(async () => ["target-secret"]);
  const judge = new JevClassifier({
    freeze: async () => connection,
    credentials: async () => ({ apiKey: "fixture-secret" }),
    redactionSecrets,
  });
  const result = await invoke(judge, {
    evidence: {
      schemaVersion: 2,
      runId: "local-run",
      resultId: "local-result",
      attemptId: "local-attempt",
      repetition: 1,
      question: evidence.question,
      expected: 42,
      finalAnswer: "target-secret",
      referenceCriteria: evidence.referenceCriteria,
    },
    redactionConnectionIds: ["target-credential-reference"],
  });
  expect(redactionSecrets).toHaveBeenCalledWith([
    "target-credential-reference",
  ]);
  const serialized = JSON.stringify(result.request);
  for (const value of [
    "target-secret",
    "target-credential-reference",
    "local-run",
    "local-attempt",
  ])
    expect(serialized).not.toContain(value);
  expect(result.request).toHaveProperty("state.expected", 42);
});
it("close interrupts and drains HTTP work, retaining checkpoint provenance", async () => {
  let admitted!: () => void;
  const entered = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, options: RequestInit) => {
      admitted();
      return new Promise<Response>((_resolve, reject) =>
        options.signal!.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        ),
      );
    }),
  );
  const judge = make();
  const pending = invoke(judge);
  const failure = expect(pending).rejects.toMatchObject({
    code: "interrupted",
    request: { model: "jev-1.13.0" },
  });
  await entered;
  await judge.close();
  await failure;
});
it("uses expanded context only after an explicit token rejection and records the provider attempts", async () => {
  const requests: RequestInit[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, options: RequestInit) => {
      requests.push(options);
      return requests.length === 1
        ? Response.json(
            { error: { code: "max_tokens_exceeded" } },
            { status: 400 },
          )
        : Response.json(response());
    }),
  );
  const result = await invoke(make());
  expect(requests).toHaveLength(2);
  expect(
    new Headers(requests[0]?.headers).has("TypeSafe-Danger-Zone-Long-Context"),
  ).toBe(false);
  expect(
    new Headers(requests[1]?.headers).get("TypeSafe-Danger-Zone-Long-Context"),
  ).toBe("true");
  expect(requests[1]?.body).toBe(requests[0]?.body);
  expect(result.contextWindow).toBe("long");
  expect(result.attempts).toMatchObject([
    { status: 400, contextWindow: "standard" },
    { status: 200, contextWindow: "long" },
  ]);
  expect(result.checks.answer.choice).toBe("acceptable");
});
it.each(["confidence", "probabilities", "choice", "model"])(
  "rejects invalid %s with raw provenance and reported usage",
  async (field) => {
    const raw = response();
    if (field === "model") raw.model = "jev-1.14.0";
    else if (field === "confidence")
      delete (raw.answers.answer! as { confidence?: number }).confidence;
    else if (field === "probabilities")
      raw.answers.answer!.probabilities.acceptable = 0.2;
    else raw.answers.answer!.choice = "unsupported";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(raw)),
    );
    await expect(invoke(make())).rejects.toMatchObject({
      code: "invalid_provider_response",
      response: raw,
      usage: { inputTokens: 1200, outputTokens: 52 },
    });
  },
);
it("discovers official model names and rejects further work after close", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      expect(url).toBe("https://api.typesafe.ai/v1/models");
      return Response.json({
        models: [
          {
            name: "jev-latest",
            description: "Current",
            release_date: "2026-09-15",
          },
        ],
      });
    }),
  );
  const judge = make();
  expect(await judge.testConnection("key")).toMatchObject({
    ok: true,
    resources: { models: [{ id: "jev-latest", provider: "typesafe" }] },
  });
  await judge.close();
  await expect(invoke(judge)).rejects.toMatchObject({ code: "unavailable" });
});
it("prices a failed HTTP response with the same known model and token totals as a malformed success", async () => {
  const body = {
    model: "jev-1.13.0",
    usage: { input_tokens: 30, output_tokens: 1 },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body, { status: 500 })),
  );
  await expect(invoke(make())).rejects.toMatchObject({
    code: "provider_failure",
    pricing: { model: body.model },
    usage: { inputTokens: 30, outputTokens: 1, costUsd: 0.00000126 },
  });
});
it("redacts decoded fields and property names in provider errors and attempt history", async () => {
  const marker = "fixture\\u002dsecret";
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(`{"${marker}":["${marker}"]}`, { status: 401 }),
    ),
  );
  const safe = { "[REDACTED]": ["[REDACTED]"] };
  await expect(invoke(make())).rejects.toMatchObject({
    response: safe,
    attempts: [{ response: safe }],
  });
});
it("rejects malformed token error codes without a longer-context replay", async () => {
  const http = vi.fn(async () =>
    Response.json(
      { error: { code: ["max_tokens_exceeded"] } },
      { status: 400 },
    ),
  );
  vi.stubGlobal("fetch", http);
  await expect(invoke(make())).rejects.toMatchObject({
    code: "provider_failure",
  });
  expect(http).toHaveBeenCalledTimes(1);
});
it.each(["jev-2.0.0", undefined, "jev-1.13.0"])(
  "prices an HTTP failure only when every contributing response identifies the priced model (%s)",
  async (model) => {
    const http = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { model, usage: { input_tokens: 1000, output_tokens: 2 } },
          { status: 429, headers: { "retry-after": "0" } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            model: "jev-1.13.0",
            usage: { input_tokens: 30, output_tokens: 1 },
          },
          { status: 500 },
        ),
      );
    vi.stubGlobal("fetch", http);
    const failure = await invoke(make()).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "provider_failure",
      usage: { inputTokens: 1030, outputTokens: 3 },
    });
    if (model === "jev-1.13.0") {
      expect(failure).toMatchObject({
        pricing: { model },
        usage: { costUsd: 0.00004326 },
      });
    } else {
      expect(failure).not.toHaveProperty("usage.costUsd");
      expect(failure).not.toHaveProperty("pricing");
    }
  },
);
it.each([200, 400])(
  "rejects invalid UTF-8 before grading or expanding HTTP %i and keeps earlier receipts",
  async (status) => {
    const bytes = Buffer.from(
      JSON.stringify({
        ...(status === 200
          ? response()
          : { error: { code: "max_tokens_exceeded" } }),
        note: "~",
      }),
    );
    bytes[bytes.indexOf("~")] = 0xff;
    const http = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          {
            model: configuration.model,
            usage: { input_tokens: 20, output_tokens: 2 },
          },
          { status: 429, headers: { "retry-after": "0" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(bytes, {
          status,
          headers: { "x-request-id": "fixture-second" },
        }),
      );
    vi.stubGlobal("fetch", http);
    await expect(invoke(make())).rejects.toMatchObject({
      code: "invalid_provider_response",
      httpStatus: status,
      requestId: "fixture-second",
      attempts: [{ status: 429 }],
      usageReports: [{ usage: { inputTokens: 20, outputTokens: 2 } }, {}],
    });
    expect(http).toHaveBeenCalledTimes(2);
  },
);
it("checks retry admission after reporting the preceding response's charge", async () => {
  const http = vi.fn(async () =>
    Response.json(
      { model: "jev-1.13.0", usage: { input_tokens: 30, output_tokens: 1 } },
      { status: 429, headers: { "retry-after": "0" } },
    ),
  );
  vi.stubGlobal("fetch", http);
  const onRetry = vi.fn();
  const beforeRetry = vi.fn(() => {
    throw Object.assign(new Error("Spending limit"), {
      code: "budget_exhausted",
    });
  });
  await expect(invoke(make(), { beforeRetry, onRetry })).rejects.toMatchObject({
    code: "budget_exhausted",
    usage: { inputTokens: 30, outputTokens: 1, costUsd: 0.00000126 },
    attempts: [{ status: 429 }],
  });
  expect(onRetry).toHaveBeenCalledWith(
    expect.objectContaining({
      usageReports: [
        { usage: { inputTokens: 30, outputTokens: 1, costUsd: 0.00000126 } },
      ],
    }),
  );
  expect(http).toHaveBeenCalledTimes(1);
});
