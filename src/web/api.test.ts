import { beforeEach, expect, it, vi } from "vitest";
const { state } = vi.hoisted(() => ({ state: vi.fn() }));
vi.mock("react", () => ({
  useState: state,
  useEffect: vi.fn(),
  useCallback: (callback: unknown) => callback,
}));
import { useEffect, type SetStateAction } from "react";
import { command, useResource, useRoute } from "./api.js";
beforeEach(() => state.mockReset());
function resourceState(errorKey: string, loaded: unknown = null, version = 0) {
  for (const value of [
    loaded,
    new Error("Old connection failed"),
    errorKey,
    version,
  ])
    state.mockReturnValueOnce([value, vi.fn()]);
}
it("retains only the same bank's data on refresh and clears the previous error", () => {
  const saved = { bank: { id: "sales" } };
  const key = 'banks.get:{"bankId":"sales"}';
  function read(
    bankId: string,
    revision: string | { refreshOn: string; resetOn?: number },
  ) {
    resourceState(`${key}:r1`, {
      data: saved,
      dataKey: key,
      resourceKey: `${key}:r1`,
      version: 0,
    });
    return useResource("banks.get", { bankId }, undefined, true, revision);
  }
  expect(read("sales", { refreshOn: "r2" })).toMatchObject({
    data: saved,
    error: null,
    stale: true,
  });
  expect(read("sales", { refreshOn: "r1" }).stale).toBe(false);
  expect(read("other", { refreshOn: "r2" }).data).toBeNull();
  expect(read("sales", "r2").data).toBeNull();
  expect(read("sales", { refreshOn: "r1", resetOn: 1 }).data).toBeNull();
});
it("marks the old bank detail stale until an explicit refresh has returned", () => {
  const data = { bank: { id: "sales" } };
  const key = 'banks.get:{"bankId":"sales"}';
  const read = (version: number) => {
    resourceState("", { data, dataKey: key, resourceKey: key, version }, 1);
    return useResource("banks.get", { bankId: "sales" });
  };
  expect(read(0)).toMatchObject({ data, stale: true });
  expect(read(1)).toMatchObject({ data, stale: false });
});
it("hides an old request error immediately when the connection changes", () => {
  resourceState('connections.test:{"connectionId":"old"}');
  expect(
    useResource("connections.test", { connectionId: "new" }).error,
  ).toBeNull();
});
it("retains failures only for the same enabled request", () => {
  resourceState('connections.test:{"connectionId":"old"}');
  expect(
    useResource("connections.test", { connectionId: "old" }).error?.message,
  ).toBe("Old connection failed");
  state.mockReset();
  resourceState('connections.test:{"connectionId":"old"}');
  expect(
    useResource("connections.test", { connectionId: "old" }, undefined, false)
      .error,
  ).toBeNull();
});

it("rejects nonfinite manually entered answers before serializing them as null", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("{}"));
  try {
    await expect(
      command("banks.create", {
        name: "bank",
        questions: [{ id: "q", text: "q", expected: JSON.parse("1e999") }],
      }),
    ).rejects.toThrow(/finite/);
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});

it("treats reopening an Observe link after an in-place selection as a fresh navigation", () => {
  const original = "#/observe/r?result=a&attempt=a1&score=one";
  const location = { hash: original };
  const browser = Object.assign(new EventTarget(), { location });
  vi.stubGlobal("window", browser);
  let current: ReturnType<typeof useRoute>;
  state.mockImplementationOnce((initial) => {
    current = initial();
    return [
      current,
      (next: SetStateAction<typeof current>) => {
        current = typeof next === "function" ? next(current) : next;
      },
    ];
  });
  vi.mocked(useEffect).mockImplementationOnce((effect) => {
    effect();
  });
  try {
    const first = useRoute();
    // replaceState changes the address without dispatching hashchange.
    location.hash = "#/observe/r?result=b&score=two";
    expect(current!).toBe(first);
    location.hash = original;
    browser.dispatchEvent(new Event("hashchange"));
    expect(current!.navigation).not.toBe(first.navigation);
    expect(current!.route).toBe(original.slice(1));
  } finally {
    vi.unstubAllGlobals();
  }
});
