import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionEditor } from "./connection-editor.js";
import { JevAssessment, jevErrorLabel } from "./jev-assessment.js";
import { RoleProvider } from "./model-fields.js";
import { JevProfileEditor, parseJevOverrides } from "./jev-profile.js";
import { JudgeSavedAnswers } from "./judge-saved.js";
import { AgentSettings } from "./agent-settings.js";
import { initialSetup } from "./drafts.js";
import {
  jevProfileSettingsSchema,
  type JevAssessmentSummary,
} from "../contracts.js";
import { AnswerSize } from "./answer-size.js";

describe("Jev presentation boundaries", () => {
  it("distinguishes provider token capacity from an incorrect answer", () => {
    expect(jevErrorLabel("token_limit_exceeded")).toBe(
      "Not judged: token limit exceeded",
    );
    expect(jevErrorLabel("capacity_exceeded")).toBe(
      "Not judged: request limit exceeded",
    );
  });
  it("offers answer-against-key criteria without trace or reference-quality controls", () => {
    const html = renderToStaticMarkup(
      <JevProfileEditor bankId="b" profiles={[]} onSaved={() => {}} />,
    );
    expect(html).toContain("Publish and activate profile");
    expect(html).toContain("Answer correctness criteria");
    expect(html).not.toContain("Evidence support criteria");
    expect(html).not.toContain("Reference consistency criteria");
    expect(html).not.toContain('aria-label="Jev required evidence"');
    expect(html).toContain("answer key");
    expect(html).toContain('aria-label="Jev question overrides"');
    expect(html).toContain('aria-label="Jev confidence threshold"');
    expect(html).toContain('aria-label="answer acceptable criterion"');
    expect(html).toContain('aria-label="answer incorrect criterion"');
    expect(html).not.toContain(
      'aria-label="answer insufficient_evidence criterion"',
    );
    expect(html).toContain("does not withhold the answer grade");
  });
  it.each([0.6, 0.9])(
    "renders a binary answer grade at confidence %s while keeping review warnings separate",
    (confidence) => {
      const value = {
        id: "answer-only",
        runId: "r",
        resultId: "q",
        attemptId: "t",
        createdAt: "today",
        kind: "rejudge",
        profileRevisionId: "p",
        profileRevisionNumber: 1,
        profileName: "Answer comparison",
        confidenceThreshold: 0.7,
        status: "completed",
        published: true,
        reviewRequired: confidence < 0.7,
        checks: {
          answer: {
            choice: "incorrect",
            confidence,
            probabilities: {
              acceptable: 1 - confidence,
              incorrect: confidence,
            },
          },
        },
      } satisfies JevAssessmentSummary;
      const html = renderToStaticMarkup(<JevAssessment assessment={value} />);
      expect(html).toContain("Answer correctness");
      expect(html).toContain("incorrect");
      expect(html).toContain(`${(confidence * 100).toFixed(1)}%`);
      if (confidence < 0.7) expect(html).toContain("Needs review");
      expect(html).not.toContain("Evidence support");
      expect(html).not.toContain("Reference consistency");
      expect(html).not.toContain("insufficient evidence");
    },
  );
  it("retains authored answer instructions when opening a historical profile", () => {
    const html = renderToStaticMarkup(
      <JevProfileEditor
        bankId="b"
        activeId="old"
        profiles={[
          {
            id: "old",
            bankId: "b",
            number: 1,
            name: "Saved criteria",
            createdAt: "today",
            digest: "digest",
            settings: jevProfileSettingsSchema.parse({
              instructions: "Keep my authored comparison rules.",
              confidenceThreshold: 0.85,
              checks: {
                answer: {
                  instructions: "Keep my permitted numeric equivalents.",
                },
              },
            }),
          },
        ]}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain("Keep my authored comparison rules.");
    expect(html).toContain("Keep my permitted numeric equivalents.");
    expect(html).toContain('value="0.85"');
    expect(html).not.toContain("Evidence support criteria");
    expect(html).not.toContain(
      'aria-label="answer insufficient_evidence criterion"',
    );
  });
  it("describes comparison input sizes without claiming that Jev receives traces", () => {
    const html = renderToStaticMarkup(<AnswerSize answer={42} />);
    expect(html).toContain("submitted answer, question, and grading rules");
    expect(html).not.toContain("trace");
  });
  it("loads saved evidence before offering a new assessment", () => {
    const html = renderToStaticMarkup(
      <JudgeSavedAnswers
        runId="r"
        workspace={{
          banks: [],
          runs: [],
          totalRuns: 0,
          blueprints: [],
          researchSessions: [],
          connections: [],
        }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain("Score saved answers");
    expect(html).toContain("Loading saved answers");
  });
  it("renders three independent classifications and probabilities without creating a pass verdict", () => {
    const value = {
      id: "a",
      runId: "r",
      resultId: "q",
      attemptId: "t",
      createdAt: "today",
      kind: "original",
      profileRevisionId: "p",
      profileRevisionNumber: 2,
      profileName: "Criteria",
      confidenceThreshold: 0.7,
      status: "completed",
      published: true,
      reviewRequired: true,
      checks: {
        answer: {
          choice: "acceptable",
          confidence: 0.6,
          probabilities: {
            acceptable: 0.6,
            incorrect: 0.3,
            insufficient_evidence: 0.1,
          },
        },
        evidence: {
          choice: "supported",
          confidence: 0.8,
          probabilities: { supported: 0.8 },
        },
        reference: {
          choice: "unknown",
          confidence: 0.7,
          probabilities: { unknown: 0.7 },
        },
      },
    } satisfies JevAssessmentSummary;
    const html = renderToStaticMarkup(<JevAssessment assessment={value} />);
    expect(html).toContain("Answer correctness");
    expect(html).toContain("Evidence support");
    expect(html).toContain("Reference consistency");
    expect(html).toContain("60.0%");
    expect(html).toContain("Needs review");
    expect(html).not.toContain("Pass");
  });
  it("keeps capacity errors separate from classifications", () => {
    const html = renderToStaticMarkup(
      <JevAssessment
        assessment={
          {
            id: "a",
            status: "error",
            published: false,
            error: { code: "capacity", message: "Provider has no capacity" },
          } as JevAssessmentSummary
        }
      />,
    );
    expect(html).toContain("capacity");
    expect(html).toContain("Provider has no capacity");
    expect(html).not.toContain("Answer correctness");
  });
  it("does not offer judge-only credentials to target, LLM judge, or researcher roles", () => {
    const target = renderToStaticMarkup(
      <AgentSettings
        draft={initialSetup()}
        set={() => {}}
        connections={[
          {
            id: "j",
            name: "Judge-only secret",
            provider: "typesafe",
            settings: {},
            credentialFields: ["apiKey"],
            hasCredentials: true,
          },
        ]}
      />,
    );
    expect(target).not.toContain("Judge-only secret");
    const html = renderToStaticMarkup(
      <RoleProvider
        label="Role authentication"
        value=""
        onChange={() => {}}
        connections={[
          {
            id: "j",
            name: "Judge-only secret",
            provider: "typesafe",
            settings: {},
            credentialFields: ["apiKey"],
            hasCredentials: true,
          },
        ]}
      />,
    );
    expect(html).not.toContain("Judge-only secret");
  });
  it("offers TypeSafe credentials without accepting custom endpoints", () => {
    const html = renderToStaticMarkup(
      <ConnectionEditor
        connection={{
          id: "j",
          name: "Jev",
          provider: "typesafe",
          settings: {},
          credentialFields: ["apiKey"],
          hasCredentials: true,
        }}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    expect(html).toContain("TypeSafe / Jev");
    expect(html).toContain('type="password"');
    expect(html).not.toContain('aria-label="API base URL"');
    expect(html).not.toContain("Advanced connection settings");
  });
});

it("rejects duplicate Jev override IDs and nested fields without merging distinct questions", () => {
  expect(() => parseJevOverrides('{"q":{},"\\u0071":{}}')).toThrow(
    /duplicate/i,
  );
  expect(() =>
    parseJevOverrides('{"q":{"instructions":"First","instructions":"Second"}}'),
  ).toThrow(/duplicate/i);
  const overrides = {
    q: { instructions: "First" },
    r: { instructions: "Second" },
  };
  expect(parseJevOverrides(JSON.stringify(overrides))).toMatchObject(overrides);
});
