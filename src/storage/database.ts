import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  Assessment,
  UsageReport,
  AssessmentPass,
  AssessmentPassSummary,
  TargetSnapshot,
  PassJudgment,
  BankFinding,
  AttemptRecord,
  AttemptSummary,
  Bank,
  BankRevision,
  Blueprint,
  EvaluatorDraft,
  EvaluatorRevision,
  ExternalTargetConfig,
  HumanReview,
  Json,
  ObservationEvent,
  ResearchRecord,
  ResultRecord,
  RunRecord,
  ScoreSet,
  ScoreSetSummary,
  AssessmentSummary,
  ResearchSummary,
  AttemptDetail,
  JevProfileRevision,
  JevAssessmentRecord,
  JevAssessmentSummary,
  TargetOutput,
  WorkspaceView,
} from "../contracts.js";
import { closeSync, openSync, realpathSync } from "node:fs";
import { AppError } from "../domain/errors.js";
import {
  openCodeToolIdentity,
  recordedGenerationUsage,
} from "../contracts/harnesses.js";
import { fitsJsonDepth, sqliteJsonDepth } from "../contracts/json.js";
import {
  jevReportedUsage,
  jevTokenTotals,
  maxJevHttpAttempts,
} from "../contracts/jev-usage.js";
import type { ResearchBudget } from "../domain/research-budget.js";
import {
  canonical,
  digest,
  hashBytes,
  id,
  matchesLegacyDigest,
  now,
} from "../domain/identity.js";

/** A Run list needs target settings and judge presence, but no reference rows. */
export type RunListing = Omit<RunRecord, "manifest"> & {
  manifest: TargetSnapshot & {
    bank: Pick<BankRevision, "bankId" | "name">;
    judge: { enabled: boolean };
    jevJudge?: { model: string };
  };
};

export interface RecordMap {
  assessmentPass: AssessmentPass;
  bankFinding: BankFinding;
  bank: Bank;
  bankRevision: BankRevision;
  evaluator: EvaluatorRevision;
  evaluatorDraft: EvaluatorDraft;
  run: RunRecord;
  result: ResultRecord;
  attempt: AttemptRecord;
  assessment: Assessment & { id: string; runId?: string };
  scoreSet: ScoreSet;
  review: HumanReview;
  blueprint: Blueprint;
  research: ResearchRecord;
  jevProfile: JevProfileRevision;
  jevAssessment: JevAssessmentRecord;
}
export type RecordKind = keyof RecordMap;
export interface RecordQuery {
  runId?: string | string[];
  resultId?: string;
  bankId?: string;
  researchSessionId?: string;
  status?: string | string[];
  limit?: number;
  offset?: number;
  descending?: boolean;
}
const policies: Record<RecordKind, { appendOnly: boolean; fixed: string[] }> = {
  assessmentPass: {
    appendOnly: false,
    fixed: [
      "runId",
      "name",
      "source",
      "createdAt",
      "parentPassId",
      "basis",
      "configuration",
    ],
  },
  bankFinding: {
    appendOnly: false,
    fixed: [
      "bankId",
      "bankRevisionId",
      "questionId",
      "kind",
      "title",
      "note",
      "createdAt",
      "runId",
      "resultId",
      "attemptId",
      "passId",
    ],
  },
  bank: { appendOnly: false, fixed: ["createdAt"] },
  bankRevision: { appendOnly: true, fixed: [] },
  evaluator: { appendOnly: true, fixed: [] },
  evaluatorDraft: { appendOnly: false, fixed: ["bankId", "createdAt"] },
  run: {
    appendOnly: false,
    fixed: ["manifest", "researchSessionId", "createdAt"],
  },
  result: { appendOnly: false, fixed: ["runId", "questionId", "repetition"] },
  attempt: {
    appendOnly: false,
    fixed: ["runId", "resultId", "number", "startedAt"],
  },
  assessment: { appendOnly: true, fixed: [] },
  scoreSet: {
    appendOnly: false,
    fixed: [],
  },
  review: { appendOnly: true, fixed: [] },
  blueprint: {
    appendOnly: false,
    fixed: [
      "sourceRunId",
      "agent",
      "target",
      "repetitions",
      "limits",
      "judge",
      "createdAt",
    ],
  },
  research: { appendOnly: false, fixed: ["configuration", "createdAt"] },
  jevProfile: { appendOnly: true, fixed: [] },
  jevAssessment: {
    appendOnly: false,
    fixed: [
      "runId",
      "resultId",
      "attemptId",
      "createdAt",
      "kind",
      "configuration",
      "configurationHash",
      "evidenceHash",
      "attemptEvidenceHash",
      "bankRevisionId",
      "evaluatorRevisionId",
      "evidence",
      "criteria",
    ],
  },
};
const queryColumns = {
  runId: "run_id",
  resultId: "result_id",
  bankId: "bank_id",
  researchSessionId: "session_id",
  status: "status",
} as const;

const readyResult = "kind='result' AND status IN ('pending','interrupted')";

// Older writers sealed the local Pause reason without the dispatch marker.
// Only check those interruptions for contradictory evidence. The ordinary
// reservation count can read the status from the index without parsing output.
const pauseCandidate = `CASE WHEN status='interrupted' THEN
  json_type(value,'$.notDispatched') IS NULL
  AND json_extract(value,'$.error') IS 'Paused before target admission.'
  AND json_extract(value,'$.failure.code') IS 'interrupted'
  AND json_extract(value,'$.failure.classification.category') IS 'unknown'
  AND json_extract(value,'$.failure.classification.retrySafety') IS 'unknown'
  AND json_type(value,'$.failure.classification.transient') IS 'false'
  AND json_type(value,'$.failure.classification.retryAfterMs') IS NULL
  AND json_type(value,'$.failure.classification.usage') IS NULL
  AND json_type(value,'$.failure.transport') IS NULL
  AND json_type(value,'$.output') IS NULL
  AND json_type(value,'$.evidenceHash') IS NULL
  AND json_type(value,'$.remoteCompletion') IS NULL
  AND json_type(value,'$.adapterCheckpoint') IS NULL
  ELSE 0 END`;
const historicalPause = `CASE WHEN ${pauseCandidate} THEN
  NOT EXISTS (SELECT 1 FROM events WHERE attempt_id=records.id
    AND type NOT IN ('question.started','target.waiting','question.interrupted'))
  ELSE 0 END`;
const attemptUsage = `COALESCE(json_extract(value,'$.output.usage'),json_extract(value,'$.failure.classification.usage'))`;
const reservedAttempt = "json_extract(value,'$.notDispatched') IS NOT 1";
const countsTowardBudget = `${reservedAttempt} AND NOT (${historicalPause})`;

const managedHarness = `CASE
  WHEN json_type(value,'$.manifest.target') IS NULL
    THEN json_extract(value,'$.manifest.agent.harness')
  WHEN json_extract(value,'$.manifest.target.kind')='managed'
    THEN json_extract(value,'$.manifest.target.agent.harness')
END`;

// Checkpoints and original assessments each gain two containers at sealing:
// a pass or score set, then its array. Keep queryable metadata in place and
// store raw evidence as JSON text only for entries that would exceed SQLite's limit.
type Grade = PassJudgment | Assessment | JevAssessmentRecord;
function mapEvidence<T extends Grade>(
  grade: T,
  convert: (value: Json | undefined) => Json | undefined,
): T {
  if ("kind" in grade)
    return {
      ...grade,
      response: convert(grade.response),
      attempts: convert(grade.attempts),
    };
  if ("deterministic" in grade)
    return {
      ...grade,
      judgeRequest: convert(grade.judgeRequest),
      judgeResponse: convert(grade.judgeResponse),
      judge: grade.judge && {
        ...grade.judge,
        custom: convert(grade.judge.custom),
      },
      deterministic: {
        ...grade.deterministic,
        details: convert(grade.deterministic.details),
      },
    };
  return {
    ...grade,
    request: convert(grade.request),
    response: convert(grade.response),
    details: convert(grade.details),
  };
}
function storeGrade<T extends Grade>(grade: T): T {
  // Jev receipts live directly in their own record and can use the full depth.
  const fits =
    "kind" in grade
      ? fitsJsonDepth(grade.response, sqliteJsonDepth - 1) &&
        fitsJsonDepth(grade.attempts, sqliteJsonDepth - 1)
      : fitsJsonDepth(grade, sqliteJsonDepth - 2);
  if (fits) return grade;
  return {
    ...mapEvidence(grade, (value) =>
      value === undefined ? undefined : canonical(value),
    ),
    encodedEvidence: true,
  };
}
function readGrade<T extends Grade>(grade: T & { encodedEvidence?: true }): T {
  if (!grade.encodedEvidence) return grade;
  delete grade.encodedEvidence;
  return mapEvidence(grade, (value) =>
    value === undefined ? undefined : (JSON.parse(value as string) as Json),
  );
}
// A transcript may fit the runtime output limit but exceed SQLite's JSON depth.
// Keep the tag on the engine record, outside arbitrary provider data.
function mapTranscript<
  T extends AttemptRecord | ResearchRecord["turns"][number],
>(item: T & { encodedTranscript?: string }, reading: boolean): T {
  const failure = "failure" in item ? item.failure : undefined;
  const transport = failure?.transport;
  // Session, turns array, turn and output wrap a researcher transcript.
  // An attempt wraps its output directly or under failure.transport.
  const depth = "input" in item ? 4 : item.output ? 2 : 3;
  const evidence =
    transport && typeof transport === "object" && !Array.isArray(transport)
      ? transport
      : undefined;
  const transcript = item.output
    ? item.output.transcript
    : evidence?.transcript;
  if (
    reading
      ? item.encodedTranscript === undefined
      : fitsJsonDepth(transcript, sqliteJsonDepth - depth)
  )
    return item;
  const { encodedTranscript } = item;
  const record = { ...item };
  delete record.encodedTranscript;
  const value: Json =
    encodedTranscript === undefined
      ? null
      : (JSON.parse(encodedTranscript) as Json);
  if (item.output) record.output = { ...item.output, transcript: value };
  else if ("failure" in record && failure && evidence)
    record.failure = {
      ...failure,
      transport: { ...evidence, transcript: value },
    };
  return reading
    ? record
    : Object.assign(record, { encodedTranscript: canonical(transcript) });
}

function mapRecordEvidence<K extends RecordKind>(
  kind: K,
  record: RecordMap[K],
  mode: "read" | "store",
): RecordMap[K] {
  if (kind === "attempt")
    return mapTranscript(
      record as AttemptRecord,
      mode === "read",
    ) as RecordMap[K];
  if (kind === "research")
    return {
      ...record,
      turns: (record as ResearchRecord).turns.map((turn) =>
        mapTranscript(turn, mode === "read"),
      ),
    };
  const transform = mode === "read" ? readGrade : storeGrade;
  if (kind === "jevAssessment")
    return transform(record as JevAssessmentRecord) as RecordMap[K];
  if (kind === "assessment")
    return transform(record as RecordMap["assessment"]) as RecordMap[K];
  if (kind === "assessmentPass")
    return {
      ...record,
      judgments: (record as AssessmentPass).judgments.map(transform),
    };
  if (kind === "scoreSet")
    return {
      ...record,
      assessments: (record as ScoreSet).assessments.map(transform),
    };
  return record;
}
function readRecord<K extends RecordKind>(
  kind: K,
  value: string,
): RecordMap[K] {
  return mapRecordEvidence(kind, JSON.parse(value) as RecordMap[K], "read");
}

const originalPass = `records.id='original_' || json_extract(records.value,'$.source') || '_' || records.run_id`;
// Match AssessmentPassService.progress and withLegacyReasons. Jev stores its
// response separately, so a missing inline response can be a settled abstention.
const pendingOriginalJudgment = `json_type(j.value,'$.response') IS NULL
    AND (json_extract(j.value,'$.explanation')='Assessment pending.'
      OR (json_extract(records.value,'$.source')='jev'
        AND json_extract(j.value,'$.explanation')='No classification returned.'))`;
const unmarkedJudgments = `CASE WHEN json_extract(records.value,'$.coverage.unjudged')>0
    AND (${originalPass} OR json_extract(records.value,'$.source')='deterministic')
  THEN EXISTS (SELECT 1 FROM json_each(records.value,'$.judgments') j
    WHERE json_extract(j.value,'$.status')='unjudged'
      AND json_extract(j.value,'$.attemptId') IS NOT NULL
      AND json_type(j.value,'$.reason') IS NULL
      AND (json_extract(records.value,'$.source')='deterministic' OR (${pendingOriginalJudgment})))
  ELSE 0 END`;

// SQLite text substr and some Node SQLite text reads stop at NUL. Read
// bounded UTF-8 bytes, then count Unicode code points as SQLite would.
const eventPreviewLimit = 1000;
const assessmentPreviewLimit = 300;
function previewBytes(sql: string, limit: number) {
  // Each code point takes at most four bytes. SQLite slices an empty blob to NULL.
  return `coalesce(substr(CAST(${sql} AS BLOB),1,${4 * limit}),x'')`;
}
function messageText(bytes: Uint8Array, limit?: number): string {
  const text = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString("utf8");
  return limit !== undefined && text.length > limit
    ? [...text].slice(0, limit).join("")
    : text;
}
function assessmentProjection(value: string): string {
  const preview = (path: string) =>
    `assessment_preview(${previewBytes(`json_extract(${value},'${path}')`, assessmentPreviewLimit)})`;
  const base = `json_set(json_remove(${value},'$.deterministic.details','$.judge.custom','$.judge.usage','$.judgeRequest','$.judgeResponse','$.encodedEvidence'),'$.deterministic.explanation',${preview("$.deterministic.explanation")})`;
  const judge = `CASE WHEN json_type(${value},'$.judge.explanation')='text' THEN json_set(${base},'$.judge.explanation',${preview("$.judge.explanation")}) ELSE ${base} END`;
  return `CASE WHEN json_type(${value},'$.judgeError')='text' THEN json_set(${judge},'$.judgeError',${preview("$.judgeError")}) ELSE ${judge} END`;
}
type RecordFilter = Omit<RecordQuery, "limit" | "offset" | "descending">;
function recordFilter(
  kind: RecordKind,
  query: RecordFilter,
): { where: string; parameters: SQLInputValue[] } {
  const clauses = ["kind=?"];
  const parameters: SQLInputValue[] = [kind];
  for (const [key, column] of Object.entries(queryColumns)) {
    const value = query[key as keyof typeof queryColumns];
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    clauses.push(
      values.length ? `${column} IN (${values.map(() => "?").join(",")})` : "0",
    );
    parameters.push(...values);
  }
  return { where: clauses.join(" AND "), parameters };
}

// V5 checkpointed the request before dispatch. Its error handler wrote all
// three zeros when there was no request, regardless of which local step failed.
// Older interruptions without usage require a known local reason.
const legacyJevBeforeRequest = `json_type(value,'$.request') IS NULL AND (
  (value -> '$.usage.inputTokens'='0' AND value -> '$.usage.outputTokens'='0'
    AND value -> '$.usage.costUsd'='0' AND json_type(value,'$.usage.cachedInputTokens') IS NULL)
  OR (json_type(value,'$.usage') IS NULL AND (
    json_extract(value,'$.error.code') IN ('not_evaluated','budget_exhausted')
    OR json_extract(value,'$.error.message') IN ('Jev was interrupted before admission.','No classification judge is configured.')
    OR (json_extract(value,'$.error.code')='interrupted'
      AND json_extract(value,'$.error.message')='The engine stopped before the classification response was saved. Usage is unknown; the request was not retried.'))))`;

// The local byte limit kept the rejected request. A provider 422 can
// share the code but carries HTTP evidence.
const jevAdmitted = `COALESCE(json_extract(value,'$.admitted'), CASE WHEN
  status='error'
  AND json_type(value,'$.attempts') IS NULL
  AND json_type(value,'$.response') IS NULL
  AND json_type(value,'$.httpStatus') IS NULL
  AND json_type(value,'$.requestId') IS NULL
  AND json_type(value,'$.contextWindow') IS NULL
  AND json_type(value,'$.usageReports') IS NULL
  AND ((${legacyJevBeforeRequest})
    OR (json_extract(value,'$.error.code')='capacity_exceeded'
        AND json_type(value,'$.usage') IS NULL
        AND json_extract(value,'$.error.message')='The complete Jev answer comparison exceeds the local 2 MiB request byte limit. No answer or reference content was truncated; this byte guard is separate from provider token capacity.'))
  THEN 0 ELSE 1 END)`;

// The v5 writer could discard partial retries and price all tokens using
// the last model. Later writers could omit fully malformed retry charges.
// Read only receipt fields, including when a strict total was stored.
// SQLite can strip the JSON subtype at a subquery boundary. Mark the
// responses as JSON again so json_object always embeds an array.
const legacyJevReceipts = `CASE WHEN status!='pending'
  AND (json_type(value,'$.admitted') IS NULL OR
    (json_type(value,'$.usage')='object' AND json_array_length(value,'$.attempts')>1))
  AND json_type(value,'$.usageReports') IS NULL
  AND json_array_length(value,'$.attempts') BETWEEN 1 AND ${maxJevHttpAttempts}
THEN json_object(
  'legacy',json_type(value,'$.admitted') IS NULL,
  'missingResponse',json_type(value,'$.response') IS NULL,
  'rejected',COALESCE(json_extract(value,'$.httpStatus') IN (429,529),0)
    OR json_extract(value,'$.error.code')='token_limit_exceeded',
  'responses',json((
    SELECT json_group_array(json_object(
      'model',substr(json_extract(a.value,'$.response.model'),1,100),
      'usage',CASE WHEN json_type(a.value,'$.response.usage')!='null' THEN json_object(
        'input_tokens',CASE WHEN json_type(a.value,'$.response.usage.input_tokens') IN ('integer','real')
          THEN json_extract(a.value,'$.response.usage.input_tokens') END,
        'output_tokens',CASE WHEN json_type(a.value,'$.response.usage.output_tokens') IN ('integer','real')
          THEN json_extract(a.value,'$.response.usage.output_tokens') END) END))
    FROM json_each(records.value,'$.attempts') a WHERE a.type='object'
  ))
) END`;

function legacyJevTotals(value: unknown) {
  if (typeof value !== "string") return;
  const { legacy, responses, missingResponse, rejected } = JSON.parse(
    value,
  ) as {
    legacy: number;
    responses: Json[];
    missingResponse: number;
    rejected: number | null;
  };
  const counts = responses.map(jevReportedUsage);
  const reports: UsageReport[] = counts.flatMap((usage) =>
    usage ? [{ usage }] : [],
  );
  if (!reports.length) return;
  // V5 had no pending-call marker. Later writers already tracked unresolved
  // requests, so only override their total if a receipt is incomplete.
  if (legacy && (missingResponse || (!rejected && !counts.at(-1))))
    reports.push({});
  const totals = jevTokenTotals(reports);
  if (!legacy && totals.usage) return;
  return { pricing: undefined, ...totals };
}

function readJudgeUsage(row: Record<string, unknown>): UsageReport["usage"] {
  if (!row.usage) return undefined;
  return recordedGenerationUsage(row.harness, JSON.parse(String(row.usage)));
}

function settledOriginalJudges(runId: string | string[]) {
  const { where, parameters } = recordFilter("assessment", { runId });
  // Legacy recovery copied the original request if it had been saved.
  // Only infer a skip when the exact local error has no evidence of a call.
  return {
    parameters,
    sql: `SELECT COALESCE(json_extract(value,'$.judge.usage'),json_extract(value,'$.judgeFailureUsage')) AS usage,
            COALESCE(json_extract(value,'$.judgeRequest.configuration.agent.harness'),
              (SELECT json_extract(run.value,'$.manifest.judge.agent.harness')
               FROM records run WHERE run.kind='run' AND run.id=records.run_id)) AS harness
          FROM records WHERE ${where}
            AND (json_type(value,'$.judge') IS NOT NULL OR json_type(value,'$.judgeError') IS NOT NULL)
            AND COALESCE(json_extract(value,'$.judgeSkipped'), CASE WHEN
              json_extract(value,'$.judgeError') IN ('Judge interrupted before admission.',
                'The engine stopped before the judge assessment was saved. Deterministic grading was recovered without another model call.')
              AND json_type(value,'$.judgeRequest') IS NULL
              AND json_type(value,'$.judgeResponse') IS NULL
              AND json_type(value,'$.judgeFailureUsage') IS NULL
              AND json_type(value,'$.judge') IS NULL
              THEN 1 ELSE 0 END)=0`,
  };
}

// Journal entries can exceed SQLite's JSON nesting limit. Preserve the
// identifiers used by eventCounts without returning tool payloads to SQL.
function activityFields(data: SQLInputValue) {
  if (data === null) return null;
  const event = JSON.parse(String(data)) as {
    id?: unknown;
    callID?: unknown;
    tool?: unknown;
    messageID?: unknown;
    message?: { content?: unknown };
  };
  const identifier = (id: unknown) =>
    typeof id === "string" || typeof id === "number" ? id : undefined;
  const content = event.message?.content;
  return JSON.stringify({
    id: identifier(event.id),
    callID: identifier(event.callID),
    tool: identifier(event.tool),
    messageID: identifier(event.messageID),
    message: Array.isArray(content)
      ? {
          content: content
            .filter((block) => block?.type === "tool_use")
            .map((block) => ({ type: "tool_use", id: identifier(block.id) })),
        }
      : undefined,
  });
}

export class Database {
  private readonly db: DatabaseSync;
  private readonly location: string;
  private readonly legacyOrdinal: number;
  constructor(path: string) {
    // SQLite inherits the catalog mode when it creates the WAL and shared-memory files.
    if (path !== ":memory:") {
      try {
        closeSync(openSync(path, "wx", 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    this.location = path === ":memory:" ? path : realpathSync(path);
    this.db = new DatabaseSync(path);
    try {
      const version = Number(
        this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0,
      );
      if (version > 7)
        throw new AppError(
          "schema_version",
          "This catalog requires a newer application version.",
        );
      this.db.function("activity_fields", activityFields);
      this.db.function("opencode_tool_key", (fields) => {
        if (fields === null) return null;
        // Multi-path json_extract retains field types without copying tool output.
        const [tool, messageID, id, callID] = JSON.parse(
          String(fields),
        ) as unknown[];
        return openCodeToolIdentity({ tool, messageID, id, callID }) ?? null;
      });
      this.db.function("assessment_preview", (data) =>
        messageText(data as Uint8Array, assessmentPreviewLimit),
      );
      this.initialize(version);
      this.legacyOrdinal = Number(
        this.db
          .prepare(
            "SELECT value FROM workspace_metadata WHERE key='legacy_ordinal'",
          )
          .get()?.value ?? 0,
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private initialize(version: number): void {
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=OFF;
      PRAGMA busy_timeout=5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS ${version > 0 && version < 5 ? "records_v5" : "records"} (
        kind TEXT NOT NULL CHECK(kind IN (${Object.keys(policies)
          .map((kind) => `'${kind}'`)
          .join(",")})),
        id TEXT NOT NULL, value TEXT NOT NULL CHECK(json_valid(value) AND json_extract(value,'$.id')=id),
        immutable INTEGER NOT NULL DEFAULT 0, ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT GENERATED ALWAYS AS (json_extract(value,'$.runId')) VIRTUAL,
        result_id TEXT GENERATED ALWAYS AS (json_extract(value,'$.resultId')) VIRTUAL,
        bank_id TEXT GENERATED ALWAYS AS (json_extract(value,'$.bankId')) VIRTUAL,
        session_id TEXT GENERATED ALWAYS AS (json_extract(value,'$.researchSessionId')) VIRTUAL,
        status TEXT GENERATED ALWAYS AS (json_extract(value,'$.status')) VIRTUAL,
        UNIQUE(kind,id)
      );
    `);
    if (version > 0 && version < 5)
      this.db.exec(`
      INSERT INTO records_v5(kind,id,value,immutable,ordinal) SELECT kind,id,value,immutable,ordinal FROM records;
      DROP TABLE records;
      ALTER TABLE records_v5 RENAME TO records;
    `);
    if (version < 6)
      this.db.exec(`
        DROP TRIGGER IF EXISTS completed_attempts_are_sealed;
        DROP TRIGGER IF EXISTS immutable_scoreSet_fields;
      `);
    if (version < 7)
      this.db.exec("DROP TRIGGER IF EXISTS immutable_bankFinding_fields;");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS records_run ON records(kind,run_id,ordinal);
      CREATE INDEX IF NOT EXISTS ready_results ON records(run_id,ordinal) WHERE ${readyResult};
      CREATE INDEX IF NOT EXISTS retry_parent ON records(json_extract(value,'$.retryOf.runId'),id) WHERE kind='run';
      CREATE INDEX IF NOT EXISTS run_intent ON records(id,json_extract(value,'$.intent')) WHERE kind='run';
      CREATE INDEX IF NOT EXISTS attempt_owner ON records(id,run_id) WHERE kind='attempt';
      DROP INDEX IF EXISTS research_attempts;
      CREATE INDEX IF NOT EXISTS research_usage ON records(run_id,status,id,${pauseCandidate},${attemptUsage}) WHERE kind='attempt' AND ${reservedAttempt};
      CREATE INDEX IF NOT EXISTS records_result ON records(kind,result_id,ordinal);
      CREATE INDEX IF NOT EXISTS assessment_attempt ON records(result_id,json_extract(value,'$.attemptId')) WHERE kind='assessment';
      CREATE INDEX IF NOT EXISTS records_bank ON records(kind,bank_id,ordinal);
      CREATE INDEX IF NOT EXISTS records_session ON records(kind,session_id,ordinal);
      CREATE INDEX IF NOT EXISTS records_status ON records(kind,status,ordinal);
      CREATE TABLE IF NOT EXISTS assessment_checkpoints (
        pass_id TEXT NOT NULL, result_id TEXT NOT NULL,
        value TEXT NOT NULL CHECK(json_valid(value) AND json_extract(value,'$.resultId') IS result_id),
        PRIMARY KEY(pass_id,result_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, session_id TEXT,
        attempt_id TEXT, created_at TEXT NOT NULL, type TEXT NOT NULL,
        message TEXT NOT NULL, data TEXT
      );
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id,sequence);
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id,sequence);
      CREATE INDEX IF NOT EXISTS events_attempt ON events(attempt_id,sequence);
      CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, hash TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL,
        FOREIGN KEY(kind,record_id) REFERENCES records(kind,id));
      CREATE TRIGGER IF NOT EXISTS records_append_only BEFORE UPDATE ON records
      WHEN OLD.immutable=1 OR OLD.kind IN (${Object.entries(policies)
        .filter(([, policy]) => policy.appendOnly)
        .map(([kind]) => `'${kind}'`)
        .join(",")})
      BEGIN SELECT RAISE(ABORT,'Published records are immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS records_keep_evidence BEFORE DELETE ON records
      WHEN OLD.kind NOT IN ('blueprint','evaluatorDraft')
      BEGIN SELECT RAISE(ABORT,'Evidence records cannot be deleted through catalog operations.'); END;
      CREATE TRIGGER IF NOT EXISTS settled_attempts_are_sealed BEFORE UPDATE ON records
      WHEN OLD.kind='attempt' AND OLD.status IN ('completed','failed','interrupted') AND OLD.value!=NEW.value
      BEGIN SELECT RAISE(ABORT,'Settled attempt evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS assessment_passes_are_sealed BEFORE UPDATE ON records
      WHEN OLD.kind='assessmentPass' AND json_extract(OLD.value,'$.status')!='running' AND OLD.value!=NEW.value
      BEGIN SELECT RAISE(ABORT,'Completed assessment passes are immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS score_sets_are_sealed BEFORE UPDATE ON records
      WHEN OLD.kind='scoreSet' AND json_remove(OLD.value,'$.published')!=json_remove(NEW.value,'$.published')
      BEGIN SELECT RAISE(ABORT,'Score set evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS score_publication_is_monotonic BEFORE UPDATE ON records
      WHEN OLD.kind='scoreSet' AND json_extract(OLD.value,'$.published')=1 AND json_extract(NEW.value,'$.published') IS NOT 1
      BEGIN SELECT RAISE(ABORT,'Published assessments cannot be unpublished.'); END;
      CREATE TRIGGER IF NOT EXISTS jev_results_are_sealed BEFORE UPDATE ON records
      WHEN OLD.kind='jevAssessment' AND json_extract(OLD.value,'$.status')!='pending'
        AND json_remove(OLD.value,'$.published')!=json_remove(NEW.value,'$.published')
      BEGIN SELECT RAISE(ABORT,'Completed judge assessments are immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS jev_publication_is_monotonic BEFORE UPDATE ON records
      WHEN OLD.kind='jevAssessment' AND json_extract(OLD.value,'$.published')=1 AND json_extract(NEW.value,'$.published') IS NOT 1
      BEGIN SELECT RAISE(ABORT,'Published judge assessments cannot be unpublished.'); END;
    `);
    for (const [kind, policy] of Object.entries(policies)) {
      if (!policy.fixed.length) continue;
      const changed = policy.fixed
        .map(
          (field) =>
            `json_extract(OLD.value,'$.${field}') IS NOT json_extract(NEW.value,'$.${field}')`,
        )
        .join(" OR ");
      this.db
        .exec(`CREATE TRIGGER IF NOT EXISTS immutable_${kind}_fields BEFORE UPDATE ON records
        WHEN OLD.kind='${kind}' AND (${changed})
        BEGIN SELECT RAISE(ABORT,'Frozen record fields are immutable.'); END;`);
    }
    if (this.db.prepare("PRAGMA foreign_key_check").all().length)
      throw new AppError(
        "schema_integrity",
        "Catalog references failed migration validation.",
      );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS workspace_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    );
    this.db
      .prepare(
        "INSERT OR IGNORE INTO workspace_metadata(key,value) VALUES ('id',?)",
      )
      .run(id("workspace"));
    if (version > 0 && version < 6)
      this.db.exec(
        "INSERT OR IGNORE INTO workspace_metadata(key,value) SELECT 'legacy_ordinal',COALESCE(MAX(ordinal),0) FROM records",
      );
    this.db.exec("PRAGMA user_version=7; COMMIT; PRAGMA foreign_keys=ON;");
  }
  workspaceId(): string {
    const identity = this.db
      .prepare("SELECT value FROM workspace_metadata WHERE key='id'")
      .get()!.value as string;
    return `workspace_${digest([identity, this.location])}`;
  }
  // Limit adapter inspection to saved targets containing this opaque reference.
  *externalRunTargets(reference: string): Iterable<ExternalTargetConfig> {
    const query = this.db.prepare(`
      SELECT DISTINCT json_extract(value, '$.manifest.target') AS target
      FROM records WHERE kind='run' AND json_extract(value, '$.manifest.target.kind')='external'
        AND EXISTS (SELECT 1 FROM json_tree(records.value, '$.manifest.target.configuration') WHERE atom=?)
    `);
    for (const row of query.iterate(reference))
      yield JSON.parse(row.target as string) as ExternalTargetConfig;
  }
  *missingOriginalJevAssessments() {
    const query = this.db.prepare(`
      SELECT a.ordinal, a.id, a.run_id AS runId, a.result_id AS resultId
      FROM records a
      JOIN records r ON r.kind='run' AND r.id=a.run_id
      WHERE a.kind='attempt' AND a.status='completed' AND a.ordinal>?
        AND json_type(r.value,'$.manifest.jevJudge')='object'
        AND NOT EXISTS (
          SELECT 1 FROM records j
          WHERE j.kind='jevAssessment' AND j.result_id=a.result_id
            AND json_extract(j.value,'$.attemptId')=a.id
            AND json_extract(j.value,'$.kind')='original'
        )
      ORDER BY a.ordinal LIMIT 100`);
    let cursor = 0;
    for (;;) {
      const rows = query.all(cursor) as Array<{
        ordinal: number;
        id: string;
        runId: string;
        resultId: string;
      }>;
      if (!rows.length) return;
      yield* rows;
      cursor = rows.at(-1)!.ordinal;
    }
  }
  jevSummaries(runId: string): JevAssessmentSummary[] {
    return this.db
      .prepare(
        `SELECT json_set(json_remove(value,'$.encodedEvidence','$.evidence','$.criteria','$.request','$.response','$.attempts','$.configuration','$.configurationHash','$.evidenceHash','$.attemptEvidenceHash','$.bankRevisionId','$.evaluatorRevisionId','$.httpStatus','$.requestId'),
      '$.profileRevisionId',json_extract(value,'$.configuration.profile.id'),
      '$.profileRevisionNumber',json_extract(value,'$.configuration.profile.number'),
      '$.profileName',json_extract(value,'$.configuration.profile.name'),
      '$.confidenceThreshold',json_extract(value,'$.criteria.confidenceThreshold')) AS summary,
      ${jevAdmitted} AS admitted,
      ${legacyJevReceipts} AS receipts
      FROM records WHERE kind='jevAssessment' AND run_id=? ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => {
        const summary = JSON.parse(
          row.summary as string,
        ) as JevAssessmentSummary;
        if (row.admitted === 0) summary.admitted = false;
        return Object.assign(summary, legacyJevTotals(row.receipts));
      });
  }
  insert<K extends RecordKind>(
    kind: K,
    record: RecordMap[K],
    immutable = false,
  ): RecordMap[K] {
    this.db
      .prepare("INSERT INTO records(kind,id,value,immutable) VALUES (?,?,?,?)")
      .run(
        kind,
        record.id,
        canonical(mapRecordEvidence(kind, record, "store")),
        immutable || policies[kind].appendOnly ? 1 : 0,
      );
    return record;
  }
  // Before v6 key order depended on the host locale. Keep the stored bytes
  // of unchanged fields so a status change cannot rewrite frozen evidence.
  private updateValue<K extends RecordKind>(
    kind: K,
    record: RecordMap[K],
  ): string {
    if (!this.legacyOrdinal) return canonical(record);
    const fields = this.db
      .prepare(
        `SELECT field.key, records.value -> field.key AS original
       FROM records, json_each(records.value) AS field
       WHERE records.kind=? AND records.id=? AND records.ordinal<=?
       ORDER BY field.id`,
      )
      .all(kind, record.id, this.legacyOrdinal);
    if (!fields.length) return canonical(record);
    const originals = new Map(
      fields.map((row) => [String(row.key), String(row.original)]),
    );
    const keys = new Set([...originals.keys(), ...Object.keys(record)]);
    const parts: string[] = [];
    for (const key of keys) {
      if (!Object.hasOwn(record, key)) continue;
      const value = record[key as keyof typeof record];
      if (value === undefined) continue;
      const next = canonical(value);
      const old = originals.get(key);
      const serialized =
        old !== undefined && canonical(JSON.parse(old)) === next ? old : next;
      parts.push(`${JSON.stringify(key)}:${serialized}`);
    }
    return `{${parts.join(",")}}`;
  }
  update<K extends RecordKind>(kind: K, record: RecordMap[K]): RecordMap[K] {
    const result = this.db
      .prepare(
        "UPDATE records SET value=? WHERE kind=? AND id=? AND immutable=0",
      )
      .run(
        this.updateValue(kind, mapRecordEvidence(kind, record, "store")),
        kind,
        record.id,
      );
    if (result.changes !== 1)
      throw new AppError(
        "immutable_or_missing",
        `Cannot update ${kind} ${record.id}.`,
      );
    return record;
  }
  get<K extends RecordKind>(
    kind: K,
    recordId: string,
  ): RecordMap[K] | undefined {
    const row = this.db
      .prepare("SELECT value FROM records WHERE kind=? AND id=?")
      .get(kind, recordId);
    return row ? readRecord(kind, row.value as string) : undefined;
  }
  require<K extends RecordKind>(kind: K, recordId: string): RecordMap[K] {
    const record = this.get(kind, recordId);
    if (!record)
      throw new AppError("not_found", `${kind} ${recordId} was not found.`);
    return record;
  }
  list<K extends RecordKind>(kind: K, query: RecordQuery = {}): RecordMap[K][] {
    const { where, parameters } = recordFilter(kind, query);
    const limit = query.limit ?? -1,
      offset = query.offset ?? 0;
    if (
      !Number.isInteger(limit) ||
      limit < -1 ||
      !Number.isInteger(offset) ||
      offset < 0
    )
      throw new AppError(
        "invalid_query",
        "Pagination requires nonnegative integers.",
      );
    parameters.push(limit, offset);
    return this.db
      .prepare(
        `SELECT value FROM records WHERE ${where} ORDER BY ordinal ${query.descending ? "DESC" : "ASC"} LIMIT ? OFFSET ?`,
      )
      .all(...parameters)
      .map((row) => readRecord(kind, row.value as string));
  }
  count(kind: RecordKind, query: RecordFilter = {}): number {
    const { where, parameters } = recordFilter(kind, query);
    return Number(
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM records WHERE ${where}`)
        .get(...parameters)?.total ?? 0,
    );
  }
  latestDraftOrder(bankId: string): number {
    const row = this.db
      .prepare(
        `SELECT max(json_extract(value,'$.saveOrder')) AS latest FROM records
       WHERE kind='evaluatorDraft' AND bank_id=?`,
      )
      .get(bankId);
    return Number(row?.latest ?? 0);
  }
  checkpointJudgment(passId: string, judgment: PassJudgment): void {
    const result = this.db
      .prepare(
        `INSERT INTO assessment_checkpoints(pass_id,result_id,value)
         SELECT id,?,? FROM records WHERE kind='assessmentPass' AND id=? AND status='running'
         ON CONFLICT(pass_id,result_id) DO UPDATE SET value=excluded.value`,
      )
      .run(judgment.resultId, canonical(storeGrade(judgment)), passId);
    if (result.changes !== 1)
      throw new AppError(
        "invalid_state",
        "Only a running assessment can checkpoint judgments.",
      );
  }
  assessmentJudgments(pass: AssessmentPass, details: boolean): PassJudgment[] {
    const projection = details
      ? "value"
      : "json_remove(value,'$.request','$.response','$.details','$.encodedEvidence')";
    const checkpoints = this.db
      .prepare(
        `SELECT result_id, ${projection} AS judgment FROM assessment_checkpoints WHERE pass_id=?`,
      )
      .all(pass.id);
    const updated = new Map(
      checkpoints.map(({ result_id, judgment }) => [
        result_id,
        readGrade(JSON.parse(judgment as string) as PassJudgment),
      ]),
    );
    return pass.judgments.map((j) => updated.get(j.resultId) ?? j);
  }
  sealAssessment(pass: AssessmentPass, onSealed: () => void): void {
    if (pass.status === "running")
      throw new AppError("invalid_state", "Cannot seal a running assessment.");
    this.transaction(() => {
      this.update("assessmentPass", pass);
      this.db
        .prepare("DELETE FROM assessment_checkpoints WHERE pass_id=?")
        .run(pass.id);
      onSealed();
    });
  }
  runListings(limit: number, offset: number): RunListing[] {
    return this.db
      .prepare(
        `SELECT json_remove(value,'$.manifest.bank.questions','$.manifest.questions',
           '$.manifest.evaluator','$.manifest.judge.instructions','$.manifest.judge.agent',
           '$.manifest.jevJudge.profile','$.manifest.jevJudge.connection') AS summary
         FROM records WHERE kind='run' ORDER BY ordinal DESC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset)
      .map((row) => JSON.parse(row.summary as string) as RunListing);
  }
  bankSummaries(): WorkspaceView["banks"] {
    return this.db
      .prepare(
        `SELECT b.value, json_array_length(r.value,'$.questions') AS questionCount,
           json_extract(r.value,'$.number') AS latestRevisionNumber
         FROM records b LEFT JOIN records r
           ON r.kind='bankRevision' AND r.id=json_extract(b.value,'$.latestRevisionId')
         WHERE b.kind='bank' ORDER BY b.ordinal`,
      )
      .all()
      .map((row) => {
        const bank = JSON.parse(row.value as string) as Bank;
        if (row.latestRevisionNumber === null)
          throw new AppError(
            "not_found",
            `bankRevision ${bank.latestRevisionId} was not found.`,
          );
        return {
          ...bank,
          questionCount: Number(row.questionCount),
          latestRevisionNumber: Number(row.latestRevisionNumber),
        };
      });
  }
  assessmentPassSummaries(runId: string) {
    return this.db
      .prepare(
        `SELECT json_set(json_remove(value,'$.configuration','$.judgments',
           '$.basis.eligibleResultIds','$.basis.excludedResultIds'),
           '$.basis.bankRevisionNumber',json_extract(value,'$.configuration.referenceBank.number')) AS summary,
           (${unmarkedJudgments}) AS stale
         FROM records WHERE kind='assessmentPass' AND run_id=? ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => ({
        summary: JSON.parse(row.summary as string) as AssessmentPassSummary,
        stale: row.stale === 1,
      }));
  }
  assessmentPassObservations(runId: string, passId?: string): AssessmentPass[] {
    return this.db
      .prepare(
        `SELECT json_set(json_remove(value,'$.configuration'),
           '$.basis.bankRevisionNumber',json_extract(value,'$.configuration.referenceBank.number'),
           '$.configuration',json('{}'),
           '$.judgments',json((
             SELECT json_group_array(json_remove(item.value,
               '$.request','$.response','$.details','$.encodedEvidence'))
             FROM json_each(records.value,'$.judgments') item
           ))) AS value
         FROM records WHERE kind='assessmentPass' AND run_id=? AND (? IS NULL OR id=?)
         ORDER BY ordinal`,
      )
      .all(runId, passId ?? null, passId ?? null)
      .map((row) => JSON.parse(row.value as string) as AssessmentPass);
  }
  eventCounts(runId: string, harness?: string) {
    // Call IDs are local to an attempt. Keep unidentified starts distinct
    // without counting their completion a second time.
    const types =
      "'usage','turn.started','agent.turn','tool.call','tool.started'";
    let events = `SELECT type FROM counted_events WHERE run_id=? AND type IN (${types})`;
    if (harness === "codex")
      events = `SELECT CASE WHEN type='tool.completed' THEN 'tool.started' ELSE type END AS kind
        FROM counted_events WHERE run_id=? AND
          (type IN (${types}) OR (type='tool.completed' AND json_type(data,'$.id')='text'))
        GROUP BY attempt_id,kind,CASE WHEN kind='tool.started'
          THEN COALESCE(json_extract(data,'$.id'),sequence) ELSE sequence END`;
    if (harness === "claude")
      events = `SELECT e.type FROM counted_events e
        LEFT JOIN json_each(CASE WHEN e.type='tool.started' THEN e.data END,'$.message.content') block
          ON CASE WHEN block.type='object' THEN json_extract(block.value,'$.type')='tool_use' END
        WHERE e.run_id=? AND e.type IN (${types})
        GROUP BY e.attempt_id,e.type,COALESCE(json_extract(block.value,'$.id'),e.sequence),
          CASE WHEN json_extract(block.value,'$.id') IS NULL THEN block.key END`;
    if (harness === "opencode")
      events = `SELECT type FROM counted_events WHERE run_id=? AND type IN ('usage','tool.completed','tool.call','turn.started','agent.turn')
        GROUP BY attempt_id,type,CASE type
          WHEN 'usage' THEN COALESCE(json_extract(data,'$.id'),sequence)
          WHEN 'tool.completed' THEN COALESCE(opencode_tool_key(
            json_extract(data,'$.tool','$.messageID','$.id','$.callID')),sequence)
          ELSE sequence END`;
    const row = this.db
      .prepare(
        `WITH counted_events AS (
          SELECT type,run_id,attempt_id,sequence,
            CASE WHEN json_valid(data) THEN data ELSE activity_fields(data) END AS data
          FROM events
        ), activity(kind) AS (${events})
         SELECT count(*) FILTER (WHERE kind IN ('tool.started','tool.completed','tool.call')) AS calls,
                count(*) FILTER (WHERE kind IN ('turn.started','agent.turn','usage')) AS turns
         FROM activity`,
      )
      .get(runId)!;
    return { toolCalls: Number(row.calls), turns: Number(row.turns) };
  }
  hasAttemptUsageEvent(attemptId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM events WHERE attempt_id=? AND type='usage' LIMIT 1",
      )
      .get(attemptId);
  }
  attemptUsageEvents(attemptId: string): Json[] | undefined {
    const size = this.db
      .prepare(
        "SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(data AS BLOB))),0) AS bytes FROM events WHERE attempt_id=? AND type='usage'",
      )
      .get(attemptId)!;
    if (Number(size.count) > 4096 || Number(size.bytes) > 1048576)
      return undefined;
    return this.db
      .prepare(
        "SELECT data FROM events WHERE attempt_id=? AND type='usage' ORDER BY sequence",
      )
      .all(attemptId)
      .map((row) => (row.data ? (JSON.parse(String(row.data)) as Json) : null));
  }
  verifyAttemptEvidence(attempt: AttemptRecord): boolean {
    if (
      !attempt.output ||
      !attempt.evidenceHash ||
      attempt.status !== "completed"
    )
      return false;
    const expected = digest(attempt.output);
    if (expected === attempt.evidenceHash) return true;
    // Historical seals hash the exact output subtree, including its old key order.
    const original = this.db
      .prepare(
        "SELECT value -> '$.output' AS output FROM records WHERE kind='attempt' AND id=? AND status='completed' AND json_extract(value,'$.evidenceHash')=?",
      )
      .get(attempt.id, attempt.evidenceHash)?.output;
    return (
      typeof original === "string" &&
      hashBytes(original) === attempt.evidenceHash &&
      digest(JSON.parse(original)) === expected
    );
  }
  /** The provider transcript sealed with an attempt's answer or failure evidence. */
  attemptTranscript(attemptId: string): Json | undefined {
    const row = this.db
      .prepare(
        "SELECT COALESCE(json_extract(value,'$.encodedTranscript'),json_quote(COALESCE(json_extract(value,'$.output.transcript'),json_extract(value,'$.failure.transport.transcript')))) AS transcript FROM records WHERE kind='attempt' AND id=?",
      )
      .get(attemptId);
    const transcript = row
      ? (JSON.parse(String(row.transcript)) as Json)
      : null;
    return transcript === null ? undefined : transcript;
  }
  attemptSummaries(runId: string): AttemptSummary[] {
    return this.db
      .prepare(
        `SELECT json_remove(value,'$.encodedTranscript','$.output','$.adapterCheckpoint','$.failure.transport') AS metadata,
      ${historicalPause} AS historical_pause,
      ${attemptUsage} AS usage,
      json_type(value,'$.output') IS NOT NULL AS has_output,
      (SELECT created_at FROM events WHERE attempt_id=records.id AND type='conversation.created' ORDER BY sequence LIMIT 1) AS conversation_start
      FROM records WHERE kind='attempt' AND run_id=? ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => {
        const attempt = JSON.parse(String(row.metadata)) as Omit<
          AttemptRecord,
          "output"
        >;
        const start = Date.parse(String(row.conversation_start));
        const finish = Date.parse(attempt.finishedAt ?? "");
        // Only a provider marker inside the completed attempt establishes post-startup latency.
        return {
          ...attempt,
          ...(row.historical_pause === 1
            ? { notDispatched: true as const }
            : {}),
          ...(attempt.status === "completed" &&
          start >= Date.parse(attempt.startedAt) &&
          finish >= start
            ? { answerAfterStartupMs: finish - start }
            : {}),
          hasOutput: row.has_output === 1,
          ...(row.usage
            ? {
                usage: JSON.parse(
                  row.usage as string,
                ) as AttemptSummary["usage"],
              }
            : {}),
        };
      });
  }
  completedResultsMissingAssessments() {
    return this.db
      .prepare(
        `SELECT r.value FROM records r
         WHERE r.kind='result' AND r.status='completed'
           AND json_extract(r.value,'$.completedAttemptId') IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM records a
             WHERE a.kind='assessment' AND a.result_id=r.id
               AND json_extract(a.value,'$.attemptId')=json_extract(r.value,'$.completedAttemptId')
           )
         ORDER BY r.ordinal`,
      )
      .all()
      .map(
        (row) =>
          JSON.parse(row.value as string) as ResultRecord & {
            completedAttemptId: string;
          },
      );
  }
  runsMissingOriginalScores(scoreIdPrefix: string): string[] {
    return this.db
      .prepare(
        `SELECT r.id FROM records r
         WHERE r.kind='run' AND r.status IN ('completed','cancelled')
           AND NOT EXISTS (
             SELECT 1 FROM records s WHERE s.kind='scoreSet' AND s.id=? || r.id
           )
         ORDER BY r.ordinal`,
      )
      .all(scoreIdPrefix)
      .map((row) => row.id as string);
  }
  deterministicAssessments(runId: string, scoreSetId?: string): Assessment[] {
    // A complete deterministic grade can be sealed without its sibling judge payloads.
    const source =
      scoreSetId === undefined
        ? "SELECT value FROM records WHERE kind='assessment' AND run_id=? ORDER BY ordinal"
        : `SELECT item.value FROM records, json_each(records.value,'$.assessments') item
         WHERE records.kind='scoreSet' AND records.run_id=? AND records.id=? ORDER BY item.key`;
    return this.db
      .prepare(
        `SELECT json_object(
          'resultId',value -> '$.resultId',
          'attemptId',value -> '$.attemptId',
          'deterministic',value -> '$.deterministic',
          'encodedEvidence',value -> '$.encodedEvidence'
        ) AS grade FROM (${source})`,
      )
      .all(...(scoreSetId === undefined ? [runId] : [runId, scoreSetId]))
      .map((row) => readGrade(JSON.parse(row.grade as string) as Assessment));
  }
  assessmentSummaries(runId: string): AssessmentSummary[] {
    return this.db
      .prepare(
        `SELECT ${assessmentProjection("value")} AS summary FROM records WHERE kind='assessment' AND run_id=? ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => JSON.parse(row.summary as string) as AssessmentSummary);
  }
  attemptEvidenceScopes(runId: string) {
    const rows = this.db
      .prepare(
        `SELECT a.id, json_extract(r.value,'$.questionId') AS question_id,
                json_extract(a.value,'$.output.evidenceScope') AS scope
         FROM records a JOIN records r ON r.kind='result' AND r.id=a.result_id
         WHERE a.kind='attempt' AND a.run_id=? AND a.status='completed'`,
      )
      .all(runId);
    return new Map(
      rows.map((row) => [
        row.id as string,
        {
          questionId: row.question_id as string,
          scope: (row.scope ?? undefined) as TargetOutput["evidenceScope"],
        },
      ]),
    );
  }
  attemptEvidenceHashes(runId: string): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT id, json_extract(value,'$.evidenceHash') AS hash
       FROM records WHERE kind='attempt' AND run_id=? AND status='completed'`,
      )
      .all(runId);
    return new Map(rows.map((row) => [row.id as string, row.hash as string]));
  }
  passStatus(
    runId: string,
    passId: string,
  ): AssessmentPass["status"] | undefined {
    return this.db
      .prepare(
        "SELECT status FROM records WHERE kind='assessmentPass' AND run_id=? AND id=?",
      )
      .get(runId, passId)?.status as AssessmentPass["status"] | undefined;
  }
  comparisonJudgments(runId: string, passId: string) {
    return this.db
      .prepare(
        `SELECT json_extract(j.value,'$.resultId') AS resultId,
                json_extract(j.value,'$.attemptId') AS attemptId,
                json_extract(j.value,'$.status') AS status,
                json_extract(j.value,'$.jevAssessmentId') AS jevAssessmentId,
                json_type(j.value,'$.request') IS NOT NULL OR json_type(j.value,'$.response') IS NOT NULL AS hasJudgeEvidence,
                json_extract(j.value,'$.request.observationLevel') AS observationLevel
         FROM records p, json_each(p.value,'$.judgments') j
         WHERE p.kind='assessmentPass' AND p.run_id=? AND p.id=?
           AND json_extract(j.value,'$.status')!='excluded'`,
      )
      .all(runId, passId) as Array<{
      resultId: string;
      attemptId: string | null;
      status: PassJudgment["status"];
      jevAssessmentId: string | null;
      hasJudgeEvidence: 0 | 1;
      observationLevel: NonNullable<TargetOutput["evidenceScope"]> | null;
    }>;
  }
  sealedPassMetadata(runId: string, passId: string) {
    const row = this.db
      .prepare(
        `SELECT json_remove(value,'$.judgments') AS metadata FROM records
         WHERE kind='assessmentPass' AND run_id=? AND id=? AND status!='running'
           AND NOT (${unmarkedJudgments})`,
      )
      .get(runId, passId);
    return row
      ? (JSON.parse(row.metadata as string) as Omit<
          AssessmentPass,
          "judgments"
        >)
      : undefined;
  }
  latestPublishedScoreId(runId: string, evaluatorRevisionId: string) {
    const row = this.db
      .prepare(
        `SELECT id FROM records WHERE kind='scoreSet' AND run_id=?
           AND json_extract(value,'$.evaluator.id')=?
           AND json_extract(value,'$.published')=1
         ORDER BY json_extract(value,'$.kind')='rescore' DESC, ordinal DESC LIMIT 1`,
      )
      .get(runId, evaluatorRevisionId);
    return row?.id as string | undefined;
  }
  scoreIncludesAttempt(
    runId: string,
    scoreSetId: string,
    resultId: string,
    attemptId: string,
  ): boolean | undefined {
    const row = this.db
      .prepare(
        `SELECT EXISTS (
           SELECT 1 FROM json_each(records.value,'$.assessments') item
           WHERE json_extract(item.value,'$.resultId')=?
             AND json_extract(item.value,'$.attemptId')=?
         ) AS included FROM records
         WHERE kind='scoreSet' AND run_id=? AND id=?`,
      )
      .get(resultId, attemptId, runId, scoreSetId);
    return row && row.included === 1;
  }
  hasAssessment(resultId: string, attemptId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM records WHERE kind='assessment' AND result_id=?
           AND json_extract(value,'$.attemptId')=?`,
      )
      .get(resultId, attemptId);
  }
  publishedRescoreIds(runId: string): string[] {
    return this.db
      .prepare(
        `SELECT id FROM records WHERE kind='scoreSet' AND run_id=?
       AND json_extract(value,'$.kind')='rescore' AND json_extract(value,'$.published')=1
       ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => row.id as string);
  }
  scoreSetSummaries(runId: string): ScoreSetSummary[] {
    return this.db
      .prepare(
        `SELECT json_remove(value,'$.assessments','$.evaluator.settings','$.evaluator.calibration.results','$.referenceBank.questions') AS metadata,
      (SELECT json_group_array(json(${assessmentProjection("item.value")})) FROM json_each(records.value,'$.assessments') item) AS assessments
      FROM records WHERE kind='scoreSet' AND run_id=? ORDER BY ordinal`,
      )
      .all(runId)
      .map((row) => ({
        ...(JSON.parse(row.metadata as string) as Omit<
          ScoreSetSummary,
          "assessments"
        >),
        assessments: JSON.parse(
          row.assessments as string,
        ) as AssessmentSummary[],
      }));
  }
  attemptAssessments(
    runId: string,
    attemptId: string,
  ): AttemptDetail["assessments"] {
    return this.db
      .prepare(
        `SELECT records.id AS score_set_id,json_extract(records.value,'$.evaluator') AS evaluator,item.value AS assessment
      FROM records JOIN json_each(records.value,'$.assessments') item WHERE records.kind='scoreSet' AND records.run_id=? AND json_extract(item.value,'$.attemptId')=? ORDER BY records.ordinal`,
      )
      .all(runId, attemptId)
      .map((row) => ({
        scoreSetId: row.score_set_id as string,
        evaluator: JSON.parse(row.evaluator as string) as EvaluatorRevision,
        assessment: readGrade(
          JSON.parse(row.assessment as string) as Assessment,
        ),
      }));
  }
  judgeRequest(attemptId: string): Json | undefined {
    const row = this.db
      .prepare(
        "SELECT data FROM events WHERE attempt_id=? AND type='judge.request' ORDER BY sequence DESC LIMIT 1",
      )
      .get(attemptId);
    return row?.data ? (JSON.parse(row.data as string) as Json) : undefined;
  }
  originalJudgeUsage(runId: string): UsageReport[] {
    const settled = settledOriginalJudges(runId);
    return this.db
      .prepare(
        `SELECT usage,harness,0 AS pending FROM (${settled.sql})
         UNION ALL
         SELECT NULL AS usage,NULL AS harness,1 AS pending FROM (
           SELECT attempt_id FROM events WHERE run_id=? AND type='judge.request'
           EXCEPT
           SELECT json_extract(value,'$.attemptId') FROM records
           WHERE kind='assessment' AND run_id=?
         )`,
      )
      .all(...settled.parameters, runId, runId)
      .map((row) => ({
        usage: readJudgeUsage(row),
        pending: row.pending === 1,
      }));
  }
  passJudgeUsage(runId: string): Array<UsageReport & { judgmentId: string }> {
    return this.db
      .prepare(
        `WITH passes AS MATERIALIZED (
          -- Resolve virtual status and harness once per pass, outside json_each.
          SELECT ordinal,id,status,json_extract(value,'$.configuration.judge.agent.harness') AS harness
          FROM records
          WHERE kind='assessmentPass' AND run_id=? AND json_extract(value,'$.source')='llm'
          ORDER BY ordinal
        ), judgments AS (
          SELECT passes.status, coalesce(checkpoint.value,item.value) AS judgment, passes.harness
          FROM passes JOIN records ON records.ordinal=passes.ordinal
          JOIN json_each(records.value,'$.judgments') item
          LEFT JOIN assessment_checkpoints checkpoint
            ON passes.status='running' AND checkpoint.pass_id=passes.id
            AND checkpoint.result_id=json_extract(item.value,'$.resultId')
        )
        SELECT harness,json_extract(judgment,'$.judgmentId') AS judgment_id,
               json_extract(judgment,'$.usage') AS usage,
               status='running' AND json_extract(judgment,'$.status')='unjudged' AND json_type(judgment,'$.response') IS NULL AS pending
        FROM judgments WHERE json_type(judgment,'$.judgmentId')='text'`,
      )
      .all(runId)
      .map((row) => ({
        judgmentId: String(row.judgment_id),
        usage: readJudgeUsage(row),
        pending: row.pending === 1,
      }));
  }
  researchController(
    sessionId: string,
  ): Pick<ResearchRecord, "id" | "status"> | undefined {
    return this.db
      .prepare("SELECT id,status FROM records WHERE kind='research' AND id=?")
      .get(sessionId) as Pick<ResearchRecord, "id" | "status"> | undefined;
  }
  researchSessions(): WorkspaceView["researchSessions"] {
    return this.db
      .prepare(
        `SELECT id,status,json_extract(value,'$.name') AS name,
          json_extract(value,'$.currentRunId') AS currentRunId,
          json_extract(value,'$.bestRunId') AS bestRunId,
          json_extract(value,'$.createdAt') AS createdAt
         FROM records WHERE kind='research' ORDER BY ordinal`,
      )
      .all() as WorkspaceView["researchSessions"];
  }
  researchBudget(sessionId: string): ResearchBudget {
    // Read numeric ceilings as JSON text. Native SQLite integers above the
    // safe integer range throw before Node can convert the saved value.
    const row = this.db
      .prepare(
        `SELECT json_extract(value,'$.createdAt') AS created_at,
          json_extract(value,'$.runIds') AS run_ids,
          json_extract(value,'$.interruptedTurns') AS interrupted,
          json_extract(value,'$.configuration.maxDurationMs') AS duration,
          json_extract(value,'$.configuration.maxTargetInvocations') AS targets,
          value -> '$.configuration.maxTotalTokens' AS tokens,
          value -> '$.configuration.maxCostUsd' AS cost
         FROM records WHERE kind='research' AND id=?`,
      )
      .get(sessionId);
    if (!row)
      throw new AppError("not_found", "The research session does not exist.");
    return {
      id: sessionId,
      createdAt: String(row.created_at),
      runIds: JSON.parse(String(row.run_ids)),
      interruptedTurns: Number(row.interrupted ?? 0),
      configuration: {
        maxDurationMs: Number(row.duration),
        maxTargetInvocations: Number(row.targets),
        ...(row.tokens === null ? {} : { maxTotalTokens: Number(row.tokens) }),
        ...(row.cost === null ? {} : { maxCostUsd: Number(row.cost) }),
      },
    };
  }
  managedRunIds(runIds: string[], harness: string): Set<string> {
    if (!runIds.length) return new Set();
    const rows = this.db
      .prepare(
        `SELECT id FROM records WHERE kind='run' AND id IN (${runIds.map(() => "?").join(",")})
           AND ${managedHarness}=?`,
      )
      .all(...runIds, harness);
    return new Set(rows.map((row) => String(row.id)));
  }
  legacyOpenCodeAttempts(runIds: string[]): Set<string> {
    if (!this.legacyOrdinal || !runIds.length) return new Set();
    const rows = this.db
      .prepare(
        `SELECT id FROM records WHERE kind='attempt' AND ordinal<=? AND run_id IN (
         SELECT id FROM records WHERE kind='run' AND id IN (${runIds.map(() => "?").join(",")})
           AND ordinal<=? AND ${managedHarness}='opencode'
       )`,
      )
      .all(this.legacyOrdinal, ...runIds, this.legacyOrdinal);
    return new Set(rows.map((row) => String(row.id)));
  }
  dispatchedAttemptCount(resultId: string): number {
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM records
           WHERE kind='attempt' AND result_id=? AND ${countsTowardBudget}`,
        )
        .get(resultId)!.total,
    );
  }
  researchTargetCount(runIds: string[]): number {
    if (!runIds.length) return 0;
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM records INDEXED BY research_usage
           WHERE kind='attempt' AND ${countsTowardBudget} AND run_id IN (${runIds.map(() => "?").join(",")})`,
        )
        .get(...runIds)!.total,
    );
  }
  researchAttemptUsage(
    runIds: string[],
    summarizedLegacyRuns: string[] = [],
  ): Pick<AttemptSummary, "id" | "runId" | "status" | "usage">[] {
    if (!runIds.length) return [];
    const parameters: SQLInputValue[] = [...runIds];
    // Resumed runs can contain both historical attempts and new attempts.
    const live = summarizedLegacyRuns.length
      ? ` AND (ordinal>? OR run_id NOT IN (${summarizedLegacyRuns.map(() => "?").join(",")}))`
      : "";
    if (live) parameters.push(this.legacyOrdinal, ...summarizedLegacyRuns);
    return this.db
      .prepare(
        `SELECT id,run_id,status,${attemptUsage} AS usage FROM records INDEXED BY research_usage
         WHERE kind='attempt' AND run_id IN (${runIds.map(() => "?").join(",")}) AND ${countsTowardBudget}${live}`,
      )
      .all(...parameters)
      .map((row) => ({
        id: String(row.id),
        runId: String(row.run_id),
        status: row.status as AttemptRecord["status"],
        usage: row.usage ? JSON.parse(row.usage as string) : undefined,
      }));
  }
  settledResearchJudgeUsage(runIds: string[]): UsageReport["usage"][] {
    const llm = settledOriginalJudges(runIds);
    const jev = recordFilter("jevAssessment", { runId: runIds });
    // Only the pending assessment uses per-request checkpoints. On settlement
    // the final aggregate replaces them, including any earlier retry charges.
    return this.db
      .prepare(
        `WITH jev AS (
           SELECT status, json_extract(value,'$.usage') AS usage,
             ${legacyJevReceipts} AS receipts,
             CASE WHEN status='pending' THEN json_extract(value,'$.usageReports') END AS reports
           FROM records WHERE ${jev.where}
            AND json_extract(value,'$.kind')='original'
            AND ${jevAdmitted}
         )
         SELECT usage, harness, NULL AS receipts FROM (${llm.sql})
         UNION ALL SELECT usage, NULL, receipts FROM jev WHERE status!='pending'
         UNION ALL SELECT json_extract(report.value,'$.usage'), NULL, NULL
           FROM jev, json_each(jev.reports) report
           WHERE json_extract(report.value,'$.pending') IS NOT 1`,
      )
      .all(...jev.parameters, ...llm.parameters)
      .map((row) => {
        const legacy = legacyJevTotals(row.receipts);
        if (legacy) return legacy.usage;
        return readJudgeUsage(row);
      });
  }
  researchUsage(sessionId: string): {
    harness: string;
    currentRunId: string;
    pending: boolean;
    interruptedTurns: number;
    turns: Array<{
      runId: string | null;
      usage?: UsageReport["usage"];
      usageScope?: string;
    }>;
  } {
    const record = this.db
      .prepare(
        `SELECT json_extract(value,'$.configuration.researcher.harness') AS harness,
                json_extract(value,'$.currentRunId') AS current_run_id,
                status IN ('running','pausing','halting','cancelling') AND json_type(value,'$.pendingTurn') IS NOT NULL AS pending,
                COALESCE(json_extract(value,'$.interruptedTurns'),0) AS interrupted
         FROM records WHERE kind='research' AND id=?`,
      )
      .get(sessionId);
    if (!record)
      throw new AppError("not_found", "The research session does not exist.");
    const turns = this.db
      .prepare(
        `SELECT COALESCE(json_extract(item.value,'$.outcome.runId'),
          CASE WHEN json_valid(json_extract(item.value,'$.input')) THEN COALESCE(
            json_extract(json_extract(item.value,'$.input'),'$.completedRun.runId'),
            json_extract(json_extract(item.value,'$.input'),'$.baselineRun.runId'),
            json_extract(json_extract(item.value,'$.input'),'$.runId')) END) AS run_id,
          json_extract(item.value,'$.output.usage') AS usage,
          json_extract(item.value,'$.output.usageScope') AS scope,
          item.key AS position, 0 AS interrupted, item.key AS ordinal
        FROM records,json_each(records.value,'$.turns') item WHERE records.kind='research' AND records.id=?
        UNION ALL
        SELECT json_extract(item.value,'$.runId'),
          json_extract(item.value,'$.usage'),json_extract(item.value,'$.usageScope'),
          json_extract(item.value,'$.beforeTurn'),1,item.key
        FROM records,json_each(records.value,'$.interruptions') item WHERE records.kind='research' AND records.id=?
        ORDER BY position,interrupted DESC,ordinal`,
      )
      .all(sessionId, sessionId)
      .map((row) => ({
        runId: row.run_id as string | null,
        usage: row.usage
          ? (JSON.parse(String(row.usage)) as UsageReport["usage"])
          : undefined,
        usageScope: row.scope ? String(row.scope) : undefined,
      }));
    return {
      harness: String(record.harness),
      currentRunId: String(record.current_run_id),
      pending: record.pending === 1,
      interruptedTurns: Number(record.interrupted),
      turns,
    };
  }
  /** A null question ID means the researcher requested the whole run. */
  researchGoldQuestions(sessionId: string): Set<string | null> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(r.value,'$.questionId') AS question_id
         FROM events e LEFT JOIN records r ON r.kind='result'
           AND r.id=json_extract(e.data,'$.resultId') AND r.run_id=e.run_id
         WHERE e.session_id=? AND e.type='research.gold.retrieved'
           AND json_extract(e.data,'$.source') IS NOT 'operator'`,
      )
      .all(sessionId);
    return new Set(rows.map((row) => row.question_id as string | null));
  }
  researchSummary(sessionId: string): ResearchSummary {
    const row = this.db
      .prepare(
        `SELECT json_remove(value,'$.turns','$.pendingTurn','$.pendingProposal','$.interruptions') AS metadata,
      (SELECT json_group_array(json_object('createdAt',json_extract(item.value,'$.createdAt'),
        'invocation',json_extract(item.value,'$.invocation'),
        'outcome',json(json_extract(item.value,'$.outcome')),
        'output',json_object(
        'conversationId',json_extract(item.value,'$.output.conversationId'),
        'message',substr(json_extract(item.value,'$.output.message'),1,1000),
        'decision',json_extract(item.value,'$.output.decision'),
        'disposition',json_extract(item.value,'$.output.disposition'),
        'control',json_extract(item.value,'$.output.control'),
        'stopCategory',json_extract(item.value,'$.output.stopCategory'),
        'reason',substr(json_extract(item.value,'$.output.reason'),1,1000),
        'usage',json(json_extract(item.value,'$.output.usage')),
        'usageScope',json_extract(item.value,'$.output.usageScope')))) FROM json_each(records.value,'$.turns') item) AS turns
      FROM records WHERE kind='research' AND id=?`,
      )
      .get(sessionId);
    if (!row)
      throw new AppError("not_found", `Research ${sessionId} was not found.`);
    const turns = JSON.parse(row.turns as string) as ResearchSummary["turns"];
    for (const turn of turns) {
      if (turn.invocation === null) delete turn.invocation;
      if (turn.outcome === null) delete turn.outcome;
      for (const [key, value] of Object.entries(turn.output))
        if (value === null)
          delete (turn.output as unknown as Record<string, unknown>)[key];
    }
    return {
      ...(JSON.parse(row.metadata as string) as Omit<ResearchSummary, "turns">),
      turns,
    };
  }
  delete(kind: "blueprint" | "evaluatorDraft", recordId: string): void {
    const result = this.db
      .prepare("DELETE FROM records WHERE kind=? AND id=? AND immutable=0")
      .run(kind, recordId);
    if (result.changes !== 1)
      throw new AppError(
        "immutable_or_missing",
        `Cannot delete ${kind} ${recordId}.`,
      );
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLITE_FULL and some I/O errors roll back the transaction themselves.
      // Older Node 22 releases do not expose isTransaction.
      if (this.db.isTransaction === false) throw error;
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        if (
          rollbackError instanceof Error &&
          rollbackError.message === "cannot rollback - no transaction is active"
        )
          throw error;
        throw new AggregateError(
          [error, rollbackError],
          "The catalog write and its rollback both failed.",
        );
      }
      throw error;
    }
  }
  append(event: {
    runId?: string;
    sessionId?: string;
    attemptId?: string;
    type: string;
    message: string;
    data?: Json;
  }): ObservationEvent {
    const createdAt = now();
    const result = this.db
      .prepare(
        "INSERT INTO events(run_id,session_id,attempt_id,created_at,type,message,data) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        event.runId ?? null,
        event.sessionId ?? null,
        event.attemptId ?? null,
        createdAt,
        event.type,
        event.message,
        event.data === undefined ? null : JSON.stringify(event.data),
      );
    return { ...event, createdAt, sequence: Number(result.lastInsertRowid) };
  }
  nextReadyResult(runId: string): ResultRecord | undefined {
    // Scanning the full run index revisits every finished slot on each admission.
    const row = this.db
      .prepare(
        `SELECT value FROM records INDEXED BY ready_results WHERE ${readyResult} AND run_id=? ORDER BY ordinal LIMIT 1`,
      )
      .get(runId);
    return row ? readRecord("result", row.value as string) : undefined;
  }
  runIntent(runId: string): RunRecord["intent"] {
    // The unique record index would reparse the frozen manifest on every check.
    const row = this.db
      .prepare(
        "SELECT json_extract(value,'$.intent') AS intent FROM records INDEXED BY run_intent WHERE kind='run' AND id=?",
      )
      .get(runId);
    if (!row) throw new AppError("not_found", `run ${runId} was not found.`);
    return row.intent as RunRecord["intent"];
  }
  attemptRunId(attemptId: string): string {
    // SQLite otherwise chooses the unique record index and parses the full
    // transcript to calculate the virtual run_id column on every cursor poll.
    const row = this.db
      .prepare(
        "SELECT run_id FROM records INDEXED BY attempt_owner WHERE kind='attempt' AND id=?",
      )
      .get(attemptId);
    if (!row)
      throw new AppError("not_found", `attempt ${attemptId} was not found.`);
    return row.run_id as string;
  }
  linkedRetryIds(runId: string): string[] {
    return this.db
      .prepare(
        `
      WITH RECURSIVE linked(id) AS (
        SELECT ?
        UNION
        SELECT r.id FROM linked JOIN records r INDEXED BY retry_parent
          ON json_extract(r.value,'$.retryOf.runId')=linked.id
        WHERE r.kind='run'
      )
      SELECT id FROM linked WHERE id<>?
    `,
      )
      .all(runId, runId)
      .map((row) => String(row.id));
  }
  researchBudgetStop(runId: string): string | undefined {
    // Only a Run event in the current execution can establish a budget halt.
    // Earlier engines wrote this same event alongside the displayed error.
    const row = this.db
      .prepare(
        `
      SELECT type, message FROM events
      WHERE run_id=? AND attempt_id IS NULL AND session_id IS NULL
        AND type IN ('run.started','run.control.requested','run.budget.exhausted')
      ORDER BY sequence DESC LIMIT 1
    `,
      )
      .get(runId);
    return row?.type === "run.budget.exhausted"
      ? String(row.message)
      : undefined;
  }
  retryConcurrency(runId: string): number | undefined {
    const row = this.db
      .prepare(
        `
      SELECT min(json_extract(data,'$.concurrency')) AS reduced
      FROM events WHERE run_id=? AND type='question.retry.waiting'
        AND json_type(data,'$.concurrency')='integer'
        AND json_extract(data,'$.concurrency')>0
    `,
      )
      .get(runId);
    return row?.reduced == null ? undefined : Number(row.reduced);
  }
  retryWait(attemptId: string) {
    const row = this.db
      .prepare(
        `SELECT created_at, json_extract(data, '$.delayMs') AS delay
       FROM events WHERE attempt_id=? AND type='question.retry.waiting'
       ORDER BY sequence DESC LIMIT 1`,
      )
      .get(attemptId);
    if (!row) return undefined;
    return { createdAt: String(row.created_at), delayMs: Number(row.delay) };
  }
  events(
    scope: { runId?: string; sessionId?: string; attemptId?: string },
    cursor = 0,
    options: { limit?: number; summary?: boolean } = {},
  ): ObservationEvent[] {
    const limit = options.limit ?? 5000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000)
      throw new AppError(
        "invalid_query",
        "Event pages require a limit from 1 to 5,000.",
      );
    const clauses = ["sequence>?"];
    const parameters: SQLInputValue[] = [cursor];
    for (const [key, column] of Object.entries({
      runId: "run_id",
      sessionId: "session_id",
      attemptId: "attempt_id",
    })) {
      const value = scope[key as keyof typeof scope];
      if (value === undefined) continue;
      clauses.push(`${column}=?`);
      parameters.push(value);
    }
    if (clauses.length === 1) return [];
    const projection = options.summary
      ? `sequence,created_at,type,${previewBytes("message", eventPreviewLimit)} AS message,run_id,session_id,attempt_id,
         CASE WHEN type='research.gold.retrieved' AND session_id IS NOT NULL
           AND run_id IS NOT NULL AND attempt_id IS NULL
           AND json_extract(data,'$.source') IN ('researcher','operator')
         THEN json_object('source',json_extract(data,'$.source'),
             'turn',json_extract(data,'$.turn'),'resultId',json_extract(data,'$.resultId'))
         END AS data`
      : "sequence,created_at,type,CAST(message AS BLOB) AS message,run_id,session_id,attempt_id,data";
    return this.db
      .prepare(
        `SELECT ${projection} FROM events WHERE ${clauses.join(" AND ")} ORDER BY sequence LIMIT ?`,
      )
      .all(...parameters, limit)
      .map((row) => ({
        sequence: Number(row.sequence),
        createdAt: row.created_at as string,
        type: row.type as string,
        message: messageText(
          row.message as Uint8Array,
          options.summary ? eventPreviewLimit : undefined,
        ),
        ...(row.run_id ? { runId: row.run_id as string } : {}),
        ...(row.session_id ? { sessionId: row.session_id as string } : {}),
        ...(row.attempt_id ? { attemptId: row.attempt_id as string } : {}),
        ...(row.data ? { data: JSON.parse(row.data as string) as Json } : {}),
      }));
  }
  idempotent(
    key: string,
    hash: string,
    input?: unknown,
    alternateHash?: string,
  ): { kind: string; id: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT i.*,r.ordinal FROM idempotency i
                JOIN records r ON r.kind=i.kind AND r.id=i.record_id WHERE i.key=?`,
      )
      .get(key);
    if (!row) return undefined;
    if (
      row.hash !== hash &&
      row.hash !== alternateHash &&
      !(
        Number(row.ordinal) <= this.legacyOrdinal &&
        input !== undefined &&
        matchesLegacyDigest(input, String(row.hash))
      )
    )
      throw new AppError(
        "idempotency_conflict",
        "This idempotency key was already used with different input.",
      );
    return { kind: row.kind as string, id: row.record_id as string };
  }
  remember(
    key: string,
    hash: string,
    kind: RecordKind,
    recordId: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO idempotency(key,hash,kind,record_id) VALUES (?,?,?,?)",
      )
      .run(key, hash, kind, recordId);
  }
  close(): void {
    this.db.close();
  }
}
