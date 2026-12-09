import { useState, type ReactNode } from "react";
import type {
  CoveredCount,
  Distribution,
  MetricCoverage,
  RunMetrics,
  ToolMetrics,
  UsageTotals,
} from "../contracts.js";
import { duration, Help, Metric } from "./ui.js";

const count = (value: number | null | undefined) =>
  value == null ? "Unknown" : value.toLocaleString("en-US");
const elapsed = (value: number | null | undefined) =>
  value == null ? "Unknown" : duration(value);
const compactCount = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 2,
});
const plural = (value: number, noun: string) =>
  `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;

export function TokenUsageHelp() {
  return (
    <Help label="Token counts">
      Input tokens are every prompt token sent on every model call: new input,
      cache writes, and cache reads. Output is text the model generated. Counts
      appear exactly as the provider reports them, and a class the provider does
      not report shows as Not reported. Pending and missing reports appear
      separately.
    </Help>
  );
}

export function UsageValue({
  value,
  reporting,
}: {
  value: number | null | undefined;
  reporting?: MetricCoverage;
}) {
  const partial =
    value != null &&
    !!reporting &&
    (reporting.missing > 0 || reporting.pending > 0);
  const label =
    value == null
      ? reporting?.missing
        ? "Not reported"
        : reporting?.pending
          ? "Pending"
          : "Unknown"
      : compactCount.format(value);
  return (
    <span className="usage-value">
      <span title={value == null ? undefined : value.toLocaleString("en-US")}>
        {label}
      </span>
      {partial && (
        <small>
          {[
            reporting.reported > 0 ? `${reporting.reported} reported` : "",
            reporting.missing > 0 ? `${reporting.missing} not reported` : "",
            reporting.pending > 0 ? `${reporting.pending} pending` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      )}
    </span>
  );
}

function Covered({ metric }: { metric?: CoveredCount }) {
  return <UsageValue value={metric?.value} reporting={metric?.coverage} />;
}

function UsageMetric({
  label,
  metric,
  help,
}: {
  label: string;
  metric?: CoveredCount;
  help?: ReactNode;
}) {
  return (
    <div className="metric">
      <span>
        {label} {help}
      </span>
      <Covered metric={metric} />
    </div>
  );
}

const connectionErrors = (errors: RunMetrics["tools"]["errors"]) =>
  errors.validation + errors.authentication + errors.query;

function outcome(metrics?: RunMetrics) {
  if (!metrics) return { value: "Unknown" };
  if (!metrics.outcome) return { value: "Not assessed" };
  const { correct, eligible, judged, name } = metrics.outcome;
  return {
    value: `${correct.toLocaleString("en-US")} / ${eligible.toLocaleString("en-US")}`,
    detail: `${judged.toLocaleString("en-US")} judged · ${name}`,
  };
}

function toolErrors(metrics?: RunMetrics) {
  const tools = metrics?.tools;
  if (!tools) return { value: "Unknown" };
  if (tools.coverage.reported === 0)
    return { value: tools.coverage.pending ? "Pending" : "Not reported" };
  const notes = [
    tools.errors.other ? plural(tools.errors.other, "other-tool error") : "",
    tools.coverage.missing ? `${tools.coverage.missing} not reported` : "",
    tools.coverage.pending ? `${tools.coverage.pending} pending` : "",
  ].filter(Boolean);
  return {
    value: count(connectionErrors(tools.errors)),
    detail: notes.length ? notes.join(" · ") : undefined,
  };
}

export function RunMetricsHeadline({ metrics }: { metrics?: RunMetrics }) {
  const answers = metrics?.time.answerAfterStartupMs;
  return (
    <div
      className="run-performance-totals"
      role="region"
      aria-label="Run metrics"
      tabIndex={0}
    >
      <Metric label="Correct answers" {...outcome(metrics)} />
      <UsageMetric
        label="Input tokens"
        metric={metrics?.tokens.input}
        help={<TokenUsageHelp />}
      />
      <UsageMetric label="Output tokens" metric={metrics?.tokens.output} />
      <UsageMetric label="Model calls" metric={metrics?.tokens.modelCalls} />
      <Metric
        label="Mean answer time"
        value={elapsed(answers?.mean)}
        detail={
          metrics
            ? `${answers!.measured} of ${plural(metrics.reliability.answered, "answer")} timed after startup`
            : undefined
        }
      />
      <Metric label="Tool errors" {...toolErrors(metrics)} />
    </div>
  );
}

const sectionStorageKey = (id: string) => `aeh.run-metrics.${id}`;
type SectionStorage = Pick<Storage, "getItem" | "setItem">;

/** Reads a remembered section state, falling back when storage is absent or blocked. */
export function storedSectionOpen(
  storage: SectionStorage | undefined,
  id: string,
  fallback: boolean,
) {
  try {
    const value = storage?.getItem(sectionStorageKey(id));
    return value === "open" ? true : value === "closed" ? false : fallback;
  } catch {
    return fallback;
  }
}

export function storeSectionOpen(
  storage: SectionStorage | undefined,
  id: string,
  open: boolean,
) {
  try {
    storage?.setItem(sectionStorageKey(id), open ? "open" : "closed");
  } catch {
    // Remembering a section is a convenience; blocked storage keeps the default.
  }
}

const browserStorage = () =>
  typeof window === "undefined" ? undefined : window.localStorage;

function Section({
  id,
  title,
  defaultOpen = false,
  children,
}: {
  id: string;
  title: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() =>
    storedSectionOpen(browserStorage(), id, defaultOpen),
  );
  return (
    <details
      className="disclosure metrics-section"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next === open) return;
        setOpen(next);
        storeSectionOpen(browserStorage(), id, next);
      }}
    >
      <summary>{title}</summary>
      {children}
    </details>
  );
}

function DistributionRow({
  label,
  value,
  format,
}: {
  label: string;
  value?: Distribution;
  format: (value: number | null | undefined) => ReactNode;
}) {
  return (
    <tr>
      <th>{label}</th>
      <td>{format(value?.mean)}</td>
      <td>{format(value?.median)}</td>
      <td>{format(value?.p90)}</td>
      <td>{format(value?.maximum)}</td>
      <td>{count(value?.measured)}</td>
    </tr>
  );
}

function DistributionTable({ children }: { children: ReactNode }) {
  return (
    <div className="table-scroll">
      <table className="performance-table">
        <thead>
          <tr>
            <th>Measure</th>
            <th>Mean</th>
            <th>Median</th>
            <th>P90</th>
            <th>Max</th>
            <th>Measured</th>
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const tokenValue = (value: number | null | undefined) =>
  value == null ? "Unknown" : <UsageValue value={Math.round(value)} />;

function ContextMetric({
  label,
  metrics,
  value,
}: {
  label: string;
  metrics?: RunMetrics;
  value: number | null | undefined;
}) {
  return (
    <div className="metric">
      <span>{label}</span>
      {metrics && value != null ? (
        <UsageValue value={value} />
      ) : (
        <strong className="metric-unknown">
          {metrics ? "Not reported" : "Unknown"}
        </strong>
      )}
    </div>
  );
}

function TokensSection({ metrics }: { metrics?: RunMetrics }) {
  const tokens = metrics?.tokens;
  return (
    <Section id="tokens" title="Tokens" defaultOpen>
      <div className="table-scroll">
        <table className="performance-table token-classes">
          <thead>
            <tr>
              <th>New input</th>
              <th>Cache write</th>
              <th>Cache read</th>
              <th>Output</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <Covered metric={tokens?.newInput} />
              </td>
              <td>
                <Covered metric={tokens?.cacheWrite} />
              </td>
              <td>
                <Covered metric={tokens?.cacheRead} />
              </td>
              <td>
                <Covered metric={tokens?.output} />
              </td>
              <td>
                <Covered metric={tokens?.total} />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="subtle">
        Input tokens in the summary are new input, cache write, and cache read
        added together. Total adds output.
      </p>
      <div className="performance-metrics">
        <ContextMetric
          label="Median first-call context"
          metrics={metrics}
          value={tokens?.firstCallContext.median}
        />
        <ContextMetric
          label="Peak call context"
          metrics={metrics}
          value={tokens?.peakCallContext}
        />
        <Metric
          label="Sessions started with a warm cache"
          value={
            !tokens
              ? "Unknown"
              : tokens.warmStarts.measured
                ? `${count(tokens.warmStarts.sessions)} of ${count(tokens.warmStarts.measured)}`
                : "Not reported"
          }
        />
        <UsageMetric label="Model calls" metric={tokens?.modelCalls} />
      </div>
      <DistributionTable>
        <DistributionRow
          label="Input per question"
          value={tokens?.inputPerQuestion}
          format={tokenValue}
        />
      </DistributionTable>
      <p className="subtle">
        Context is the prompt one model call sends, including cached text. A
        warm start means the first call already read from the provider cache,
        which can be left by earlier sessions.
      </p>
    </Section>
  );
}

function ToolTable({
  title,
  tools,
  connection,
}: {
  title: string;
  tools: ToolMetrics[];
  connection: boolean;
}) {
  return (
    <div className="table-scroll">
      <table className="performance-table">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Calls</th>
            {connection ? (
              <>
                <th>Schema validation</th>
                <th>Authentication</th>
                <th>Query or semantic</th>
              </>
            ) : (
              <th>Errors</th>
            )}
          </tr>
        </thead>
        <tbody>
          {tools.length === 0 && (
            <tr>
              <td colSpan={connection ? 5 : 3}>No calls recorded</td>
            </tr>
          )}
          {tools.map((tool) => (
            <tr key={`${tool.server ?? ""}:${tool.name}`}>
              <th>
                {tool.name}
                {tool.server && <small> {tool.server}</small>}
              </th>
              <td>{count(tool.calls)}</td>
              {connection ? (
                <>
                  <td>{count(tool.errors.validation)}</td>
                  <td>{count(tool.errors.authentication)}</td>
                  <td>{count(tool.errors.query)}</td>
                </>
              ) : (
                <td>{count(tool.errors.other)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ToolsSection({ metrics }: { metrics?: RunMetrics }) {
  const tools = metrics?.tools;
  const coverage = tools?.coverage;
  return (
    <Section id="tools" title="Tools">
      {!tools ? (
        <p className="subtle">Unknown</p>
      ) : coverage!.reported === 0 ? (
        <p className="subtle">
          {coverage!.pending ? "Pending" : "Not reported"}
        </p>
      ) : (
        <>
          <ToolTable
            title="Connection tools"
            connection
            tools={tools.byTool.filter((tool) => tool.source === "connection")}
          />
          <ToolTable
            title="Harness and client tools"
            connection={false}
            tools={tools.byTool.filter((tool) => tool.source === "harness")}
          />
          {(coverage!.missing > 0 || coverage!.pending > 0) && (
            <p className="subtle">
              Tool calls cover {plural(coverage!.reported, "attempt")}.
              {coverage!.missing ? ` ${coverage!.missing} not reported.` : ""}
              {coverage!.pending ? ` ${coverage!.pending} pending.` : ""}
            </p>
          )}
        </>
      )}
      <p className="subtle">
        Connection tools come from the configured connections under test.
        Harness and client tools, such as answer submission and file reads, are
        counted apart so they never inflate the connection error count.
      </p>
    </Section>
  );
}

function TimeSection({ metrics }: { metrics?: RunMetrics }) {
  const time = metrics?.time;
  return (
    <Section id="time" title="Time">
      <div className="performance-metrics">
        <Metric label="Run duration" value={elapsed(time?.durationMs)} />
      </div>
      <DistributionTable>
        <DistributionRow
          label="Answer after startup"
          value={time?.answerAfterStartupMs}
          format={elapsed}
        />
        <DistributionRow
          label="Startup overhead"
          value={time?.startupMs}
          format={elapsed}
        />
        <DistributionRow
          label="Full attempt"
          value={time?.fullAttemptMs}
          format={elapsed}
        />
      </DistributionTable>
      <p className="subtle">
        Run duration is elapsed wall time and includes pauses. Answer time
        begins when the provider reports its conversation and ends when the
        harness records the answer. Startup overhead is the time before that,
        including setup and waiting for a connection.
      </p>
    </Section>
  );
}

function ReliabilitySection({ metrics }: { metrics?: RunMetrics }) {
  const reliability = metrics?.reliability;
  return (
    <Section id="reliability" title="Reliability">
      <div className="performance-metrics">
        <Metric label="Attempts" value={count(reliability?.attempts)} />
        <Metric label="Retries" value={count(reliability?.retries)} />
        <Metric label="Answers recorded" value={count(reliability?.answered)} />
        <Metric
          label="Execution failures"
          value={count(reliability?.failures)}
        />
        <Metric
          label="Interrupted attempts"
          value={count(reliability?.interrupted)}
        />
      </div>
    </Section>
  );
}

function UsageRow({
  label,
  usage,
  calls,
}: {
  label: string;
  usage?: UsageTotals;
  calls: ReactNode;
}) {
  return (
    <tr>
      <th>{label}</th>
      <td>
        <UsageValue
          value={usage?.inputTokens}
          reporting={usage?.reporting?.inputTokens}
        />
      </td>
      <td>
        <UsageValue
          value={usage?.cachedInputTokens}
          reporting={usage?.reporting?.cachedInputTokens}
        />
      </td>
      <td>
        <UsageValue
          value={usage?.outputTokens}
          reporting={usage?.reporting?.outputTokens}
        />
      </td>
      <td>{calls}</td>
    </tr>
  );
}

function AgentsSection({ metrics }: { metrics?: RunMetrics }) {
  const tokens = metrics?.tokens;
  return (
    <Section id="agents" title="Researcher and judges">
      <div className="table-scroll">
        <table className="performance-table">
          <thead>
            <tr>
              <th>Activity</th>
              <th>
                Input tokens <TokenUsageHelp />
              </th>
              <th>Cache read</th>
              <th>Output</th>
              <th>Turns / calls</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>Target agent</th>
              <td>
                <Covered metric={tokens?.input} />
              </td>
              <td>
                <Covered metric={tokens?.cacheRead} />
              </td>
              <td>
                <Covered metric={tokens?.output} />
              </td>
              <td>
                <Covered metric={tokens?.modelCalls} />
              </td>
            </tr>
            <UsageRow
              label="Researcher (this run)"
              usage={metrics?.researcher}
              calls={count(metrics?.researcher.turns)}
            />
            <UsageRow
              label="Judges"
              usage={metrics?.judges}
              calls={count(metrics?.judges.calls)}
            />
          </tbody>
        </table>
      </div>
      <p className="subtle">
        Target calls are model calls. Researcher usage counts decisions made
        after this run, and zero means no researcher turn is attributed to it.
        Judge calls are judgments that used a model.
      </p>
    </Section>
  );
}

export function RunMetricsSummary({ metrics }: { metrics?: RunMetrics }) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Metrics</h2>
        <Help label="Run metrics">
          Metrics come from the evidence sealed with each attempt. Large counts
          use K for thousand and M for million. Hover over a count for its exact
          value. Expand a section for detail; the page remembers which sections
          you opened.
        </Help>
      </div>
      <div className="panel-body metrics-sections">
        <TokensSection metrics={metrics} />
        <ToolsSection metrics={metrics} />
        <TimeSection metrics={metrics} />
        <ReliabilitySection metrics={metrics} />
        <AgentsSection metrics={metrics} />
      </div>
    </section>
  );
}
