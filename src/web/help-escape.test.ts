import { expect, it, vi } from "vitest";
import { listenForHelpEscape } from "./ui.js";

it("dismisses hovered help from a sibling field but leaves nested dialogs alone", () => {
  const editor = {};
  const input = { closest: () => editor };
  const ownerDocument = Object.assign(new EventTarget(), {
    activeElement: input,
  });
  const trigger = {
    ownerDocument,
    closest: () => editor,
  } as unknown as HTMLElement;
  const press = (key: string) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
    });
    ownerDocument.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const hide = vi.fn();
  const stop = listenForHelpEscape(trigger, hide);
  expect(press("Enter")).toBe(false);
  ownerDocument.activeElement = { closest: () => ({}) };
  expect(press("Escape")).toBe(false);
  ownerDocument.activeElement = input;
  expect(press("Escape")).toBe(true);
  stop();
  expect(press("Escape")).toBe(false);
  expect(hide).toHaveBeenCalledTimes(1);
});
