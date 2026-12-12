import { expect, it, vi } from "vitest";
import { notifyJevProfileChange, useBankDetail } from "./bank-detail.js";

const cleanups = vi.hoisted(() => [] as Array<() => void>);
vi.mock("react", () => ({
  useLayoutEffect(effect: () => () => void) {
    cleanups.push(effect());
  },
}));
vi.mock("./api.js", () => ({
  useResource: () => ({ refresh: vi.fn() }),
}));

it("refreshes only mounted catalogs for the bank whose Jev profiles changed", () => {
  const original = useBankDetail("first");
  cleanups.pop()!();
  const reopened = useBankDetail("first");
  const another = useBankDetail("second");
  try {
    notifyJevProfileChange("first");
    expect(original.refresh).not.toHaveBeenCalled();
    expect(reopened.refresh).toHaveBeenCalledTimes(1);
    expect(another.refresh).not.toHaveBeenCalled();
  } finally {
    for (const cleanup of cleanups.splice(0)) cleanup();
  }
});
