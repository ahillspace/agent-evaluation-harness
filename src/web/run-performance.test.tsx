import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  UsageValue,
  RunMetricsHeadline,
  RunMetricsSummary,
  storedSectionOpen,
  storeSectionOpen,
} from "./run-performance.js";
import type { RunMetrics } from "../contracts.js";

const all = { reported: 2, missing: 0, pending: 0 };
const none = { validation: 0, authentication: 0, query: 0, other: 0 };
const usage = {
  inputTokens: 1000,
  outputTokens: 50,
  cachedInputTokens: 800,
  costUsd: null,
};
const metrics: RunMetrics = {
  outcome: {
    passId: "pass",
    name: "Deterministic",
    correct: 106,
    judged: 160,
    eligible: 166,
  },
  tokens: {
    input: { value: 46653069, coverage: all },
    newInput: { value: 1292, coverage: all },
    cacheWrite: { value: 4524343, coverage: all },
    cacheRead: { value: 42127434, coverage: all },
    output: { value: 426724, coverage: all },
    total: { value: 47079793, coverage: all },
    modelCalls: { value: 646, coverage: all },
    inputPerQuestion: {
      mean: 281043,
      median: 201404,
      p90: 512000,
      maximum: 900000,
      measured: 166,
    },
    firstCallContext: { median: 66428, measured: 166 },
    peakCallContext: 120345,
    warmStarts: { sessions: 112, measured: 166 },
  },
  tools: {
    byTool: [
      {
        name: "query-datasource",
        server: "tableau",
        source: "connection",
        calls: 353,
        errors: { ...none, validation: 45, authentication: 10, query: 20 },
      },
      {
        name: "submit_answer",
        server: "answer",
        source: "harness",
        calls: 167,
        errors: { ...none, other: 1 },
      },
    ],
    connectionCalls: 353,
    harnessCalls: 167,
    errors: { validation: 45, authentication: 10, query: 20, other: 1 },
    coverage: all,
  },
  time: {
    durationMs: 600000,
    answerAfterStartupMs: {
      mean: 21245,
      median: 19000,
      p90: 35000,
      maximum: 60000,
      measured: 166,
    },
    fullAttemptMs: {
      mean: 25000,
      median: 23000,
      p90: 39000,
      maximum: 64000,
      measured: 166,
    },
    startupMs: {
      mean: 3800,
      median: 3700,
      p90: 4100,
      maximum: 5000,
      measured: 166,
    },
  },
  reliability: {
    attempts: 166,
    retries: 0,
    answered: 166,
    failures: 0,
    interrupted: 0,
  },
  researcher: { ...usage, turns: 1 },
  judges: { ...usage, calls: 3 },
};

it("leads with outcome, all prompt tokens, output, model calls, answer time, and tool errors", () => {
  const html = renderToStaticMarkup(
    <RunMetricsHeadline
      metrics={metrics}
      score={{
        name: "Deterministic",
        coverage: { correct: 106, judged: 160, eligible: 166 },
      }}
    />,
  );
  for (const label of [
    "Correct answers",
    "Input tokens",
    "Output tokens",
    "Model calls",
    "Mean answer time",
    "Tool errors",
  ])
    expect(html).toContain(label);
  expect(html).toContain("106 / 166");
  expect(html).toContain('title="46,653,069"');
  expect(html).toContain('title="426,724"');
  expect(html).toContain(">646<");
  expect(html).toContain("21.2 s");
  expect(html).toContain(">75<");
  expect(html).toContain("1 other-tool error");
  expect(html).not.toContain("Target turns");
  expect(html).not.toContain("Cache tokens");
});

it("explains that input tokens include every prompt token class", () => {
  const html = renderToStaticMarkup(<RunMetricsHeadline metrics={metrics} />);
  expect(html).toContain("new input, cache writes, and cache reads");
  expect(html).not.toContain("excluding reused");
});

it("shows each token class separately and never merges them", () => {
  const html = renderToStaticMarkup(<RunMetricsSummary metrics={metrics} />);
  for (const label of [
    "New input",
    "Cache write",
    "Cache read",
    "Output",
    "Total",
  ])
    expect(html).toContain(`>${label}<`);
  expect(html).toContain('title="1,292"');
  expect(html).toContain('title="4,524,343"');
  expect(html).toContain('title="42,127,434"');
  expect(html).toContain('title="47,079,793"');
  expect(html).toContain("Input per question");
  expect(html).toContain("Median first-call context");
  expect(html).toContain("Peak call context");
  expect(html).toContain("112 of 166");
});

it("reports classes a provider omits as not reported instead of zero", () => {
  const html = renderToStaticMarkup(
    <RunMetricsSummary
      metrics={{
        ...metrics,
        tokens: {
          ...metrics.tokens,
          cacheWrite: {
            value: null,
            coverage: { reported: 0, missing: 2, pending: 0 },
          },
          modelCalls: {
            value: null,
            coverage: { reported: 0, missing: 2, pending: 0 },
          },
          firstCallContext: { median: null, measured: 0 },
          peakCallContext: null,
          warmStarts: { sessions: 0, measured: 0 },
        },
      }}
    />,
  );
  expect(html).toContain("Not reported");
  expect(html).not.toContain("0 of 0");
});

it("groups the summary into collapsible sections with tokens open by default", () => {
  const html = renderToStaticMarkup(<RunMetricsSummary metrics={metrics} />);
  const sections = [...html.matchAll(/<details([^>]*)><summary>([^<]+)</g)].map(
    (match) => [match[2], match[1]!.includes("open")],
  );
  expect(sections).toEqual([
    ["Tokens", true],
    ["Tools", false],
    ["Time", false],
    ["Reliability", false],
    ["Researcher and judges", false],
  ]);
});

it("explains partial Code Mode tool coverage alongside recorded calls", () => {
  const limited: RunMetrics = {
    ...metrics,
    tools: {
      ...metrics.tools,
      coverage: { ...all, excludesStandaloneCode: true },
    },
  };
  const summary = renderToStaticMarkup(<RunMetricsSummary metrics={limited} />);
  expect(summary).toContain("submit_answer");
  expect(summary).toMatch(/Codex.*standalone JavaScript/);
  expect(
    renderToStaticMarkup(<RunMetricsHeadline metrics={limited} />),
  ).toContain("Partial tool coverage");
  expect(
    renderToStaticMarkup(<RunMetricsSummary metrics={metrics} />),
  ).not.toContain("standalone JavaScript");
});

it("separates connection tools from harness tools and splits errors by kind", () => {
  const html = renderToStaticMarkup(<RunMetricsSummary metrics={metrics} />);
  expect(html).toContain("Connection tools");
  expect(html).toContain("Harness and client tools");
  expect(html.indexOf("query-datasource")).toBeLessThan(
    html.indexOf("Harness and client tools"),
  );
  expect(html.indexOf("submit_answer")).toBeGreaterThan(
    html.indexOf("Harness and client tools"),
  );
  for (const label of [
    "Schema validation",
    "Authentication",
    "Query or semantic",
  ])
    expect(html).toContain(label);
  expect(html).toContain(">45<");
  expect(html).toContain(">10<");
  expect(html).toContain(">20<");
});

it("shows unknown values before the catalog loads", () => {
  const headline = renderToStaticMarkup(<RunMetricsHeadline />);
  const summary = renderToStaticMarkup(<RunMetricsSummary />);
  expect(headline).toContain("Unknown");
  expect(summary).toContain("Unknown");
  expect(summary).toContain("Target agent");
  expect(summary).not.toContain(">0<");
});

it("remembers which sections are expanded", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  expect(storedSectionOpen(storage, "tools", false)).toBe(false);
  storeSectionOpen(storage, "tools", true);
  expect(storedSectionOpen(storage, "tools", false)).toBe(true);
  storeSectionOpen(storage, "tokens", false);
  expect(storedSectionOpen(storage, "tokens", true)).toBe(false);
  expect(storedSectionOpen(undefined, "tokens", true)).toBe(true);
  const broken = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  expect(storedSectionOpen(broken, "tools", false)).toBe(false);
  expect(() => storeSectionOpen(broken, "tools", true)).not.toThrow();
});

it("keeps a reported subtotal visible while another call is pending", () => {
  const html = renderToStaticMarkup(
    <UsageValue
      value={1234567}
      reporting={{ reported: 22, missing: 0, pending: 1 }}
    />,
  );
  expect(html).toContain("1.23M");
  expect(html).toContain('title="1,234,567"');
  expect(html).toContain("22 reported");
  expect(html).toContain("1 pending");
  expect(html).not.toContain("Unknown");
});

it("distinguishes unreported settled calls, pending calls, and no calls", () => {
  expect(
    renderToStaticMarkup(
      <UsageValue
        value={null}
        reporting={{ reported: 0, missing: 0, pending: 1 }}
      />,
    ),
  ).toContain("Pending");
  expect(
    renderToStaticMarkup(
      <UsageValue
        value={null}
        reporting={{ reported: 0, missing: 2, pending: 0 }}
      />,
    ),
  ).toContain("Not reported");
  const partial = renderToStaticMarkup(
    <UsageValue
      value={900}
      reporting={{ reported: 1, missing: 1, pending: 0 }}
    />,
  );
  expect(partial).toContain("900");
  expect(partial).toContain("1 not reported");
  expect(
    renderToStaticMarkup(
      <UsageValue
        value={0}
        reporting={{ reported: 0, missing: 0, pending: 0 }}
      />,
    ),
  ).toContain(">0<");
});

it("renders every metrics section when browser storage access is denied", () => {
  vi.stubGlobal("window", {
    get localStorage() {
      throw new DOMException("Storage access is blocked", "SecurityError");
    },
  });
  try {
    const html = renderToStaticMarkup(<RunMetricsSummary metrics={metrics} />);
    for (const label of [
      "Tokens",
      "Tools",
      "Time",
      "Reliability",
      "Researcher and judges",
    ])
      expect(html).toContain(label);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows the displayed score when a finding links to a different pass", () => {
  const html = renderToStaticMarkup(
    <RunMetricsHeadline
      metrics={metrics}
      score={{
        name: "Linked",
        coverage: { correct: 2, judged: 2, eligible: 2 },
      }}
    />,
  );
  expect(html).toContain("2 / 2");
  expect(html).toContain("2 judged · Linked");
});
it("shows mixed pending and missing counts even without a token or tool subtotal", () => {
  const coverage = { reported: 0, missing: 2, pending: 1 };
  const mixed = {
    ...metrics,
    tokens: { ...metrics.tokens, output: { value: null, coverage } },
    tools: { ...metrics.tools, coverage },
  };
  const headline = renderToStaticMarkup(<RunMetricsHeadline metrics={mixed} />);
  const summary = renderToStaticMarkup(<RunMetricsSummary metrics={mixed} />);
  for (const section of [
    headline.split("Output tokens")[1]?.split("Model calls")[0],
    headline.split("Tool errors")[1],
    summary.split("<summary>Tools</summary>")[1]?.split("</details>")[0],
  ]) {
    expect(section).toContain("2 not reported");
    expect(section).toContain("1 pending");
  }
});
