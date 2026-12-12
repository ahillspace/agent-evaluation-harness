import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunView } from "../contracts.js";
import { requestDigest } from "./pending-requests.js";
import {
  RetryFailures,
  retryFailed,
  retryNavigation,
} from "./retry-failures.js";

function view(status: string, available: boolean) {
  return {
    run: { id: "run" },
    results: [{ id: "r", status }],
    retryEligibility: {
      available,
      resultIds: ["r"],
      selectionDigest: "a".repeat(64),
      requiresAcknowledgment: false,
      reason: "Stop active work first.",
    },
  } as unknown as RunView;
}
it("does not offer retries for completed or incorrectly graded answers", () => {
  expect(
    renderToStaticMarkup(
      <RetryFailures workspaceId="workspace" view={view("completed", true)} />,
    ),
  ).toBe("");
});
it("uses application retry eligibility rather than inferring safety from the UI", () => {
  const html = renderToStaticMarkup(
    <RetryFailures workspaceId="workspace" view={view("failed", false)} />,
  );
  expect(html).toContain("disabled");
  expect(html).toContain("Stop active work first.");
  expect(html).toContain("Rerun failed questions (1)");
  expect(
    renderToStaticMarkup(
      <RetryFailures workspaceId="workspace" view={view("failed", true)} />,
    ),
  ).not.toContain("disabled");
});

it("retains only unconfirmed requests and sends a compact selection", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const requests: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (_url: string, { body }: { body: string }) => {
    requests.push(JSON.parse(body));
    if (requests.length === 1) throw new Error("Connection reset");
    return Response.json({ run: { id: "child" } });
  });
  try {
    const original = {
      runId: "parent",
      selectionDigest: "a".repeat(64),
      acknowledgeDuplicateWork: true,
    };
    await expect(retryFailed("workspace", original)).rejects.toThrow(
      "Connection reset",
    );
    await retryFailed("other", original);
    await retryFailed("workspace", {
      ...original,
      selectionDigest: "b".repeat(64),
    });
    await retryFailed("workspace", original);
    await retryFailed("workspace", original);
    expect(requests[0]).not.toHaveProperty("resultIds");
    expect(requests[0]).toMatchObject(original);
    expect(requests[3]).toEqual(requests[0]);
    expect(new Set(requests.map((r) => r.idempotencyKey)).size).toBe(4);
    expect(storage.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([false, true])(
  "keeps the pending retry key when acknowledgment changes from %s",
  async (prior) => {
    const storage = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, { body }: { body: string }) => {
      requests.push(JSON.parse(body));
      if (requests.length === 1)
        return Response.json(
          { error: { code: "internal_error", message: "Lost reply" } },
          { status: 500 },
        );
      if (requests.length === 3)
        return Response.json(
          {
            error: {
              code: "duplicate_work_acknowledgment_required",
              message: "Review prior work",
            },
          },
          { status: 400 },
        );
      return Response.json({ run: { id: "child" } });
    });
    try {
      const input = {
        runId: "parent",
        selectionDigest: "a".repeat(64),
        acknowledgeDuplicateWork: prior,
      };
      const key = crypto.randomUUID();
      storage.set(
        "aeh.retry-failed.v1:workspace:parent",
        JSON.stringify({ key, digest: await requestDigest(input) }),
      );
      await expect(retryFailed("workspace", input)).rejects.toThrow(
        "Lost reply",
      );
      await retryFailed("workspace", {
        ...input,
        acknowledgeDuplicateWork: !prior,
      });
      expect(requests[0]?.idempotencyKey).toBe(key);
      expect(requests[1]).toEqual({
        ...requests[0],
        acknowledgeDuplicateWork: !prior,
      });
      expect(storage.size).toBe(0);
      await expect(
        retryFailed("workspace", { ...input, acknowledgeDuplicateWork: false }),
      ).rejects.toThrow("Review prior work");
      expect(storage.size).toBe(0);
      await retryFailed("workspace", {
        ...input,
        acknowledgeDuplicateWork: true,
      });
      expect(requests[3]?.idempotencyKey).not.toBe(requests[0]?.idempotencyKey);
      expect(storage.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("opens the linked retry only while its originating dialog is current", () => {
  const location = { hash: "#/observe/run" };
  vi.stubGlobal("window", { location });
  try {
    const button = { isConnected: true };
    const finish = retryNavigation(button);
    const child = { run: { id: "child" } } as RunView;
    location.hash = "#/banks";
    finish(child);
    expect(location.hash).toBe("#/banks");
    location.hash = "#/observe/run";
    button.isConnected = false;
    finish(child);
    expect(location.hash).toBe("#/observe/run");
    retryNavigation({ isConnected: true })(child);
    expect(location.hash).toBe("/observe/child");
  } finally {
    vi.unstubAllGlobals();
  }
});
