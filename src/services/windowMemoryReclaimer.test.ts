import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import {
  runWindowMemoryReclaim,
  startWindowMemoryReclaimer,
  subscribeWindowMemoryReclaim,
  type MemoryReclaimLevel,
} from "./windowMemoryReclaimer";

const DOM_KEYS = [
  "window",
  "document",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "navigator",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;

beforeEach(() => {
  for (const key of DOM_KEYS) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});

afterEach(async () => {
  await domWindow.happyDOM.abort();
  for (const key of DOM_KEYS) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("windowMemoryReclaimer", () => {
  test("notifies subscribers on manual runWindowMemoryReclaim", () => {
    const seen: MemoryReclaimLevel[] = [];
    const unsub = subscribeWindowMemoryReclaim((level) => seen.push(level));
    runWindowMemoryReclaim("background");
    runWindowMemoryReclaim("hidden");
    unsub();
    expect(seen).toEqual(["background", "hidden"]);
  });

  test("triggers hidden reclaim after delay and cancels if window becomes visible again", async () => {
    const onReclaim = mock((_level: MemoryReclaimLevel) => {});
    const unsub = subscribeWindowMemoryReclaim(onReclaim);
    const stop = startWindowMemoryReclaimer({ hiddenDelayMs: 40, blurDelayMs: 40 });

    // Cancel before timer fires
    setDocumentHidden(true);
    await waitMs(15);
    setDocumentHidden(false);
    await waitMs(50);
    expect(onReclaim).not.toHaveBeenCalled();

    // Let hidden timer fire
    setDocumentHidden(true);
    await waitMs(70);
    expect(onReclaim).toHaveBeenCalledWith("hidden");

    stop();
    unsub();
  });

  test("triggers background reclaim on blur and cancels on focus", async () => {
    const onReclaim = mock((_level: MemoryReclaimLevel) => {});
    const unsub = subscribeWindowMemoryReclaim(onReclaim);
    const stop = startWindowMemoryReclaimer({ hiddenDelayMs: 40, blurDelayMs: 40 });

    window.dispatchEvent(new Event("blur"));
    await waitMs(15);
    window.dispatchEvent(new Event("focus"));
    await waitMs(50);
    expect(onReclaim).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("blur"));
    await waitMs(70);
    expect(onReclaim).toHaveBeenCalledWith("background");

    stop();
    unsub();
  });
});
