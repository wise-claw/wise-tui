import { expect, mock, test } from "bun:test";
import { frame } from "./run-native-validation.mjs";

test("a suspended native frame fails explicitly instead of hanging the validation job", async () => {
  const previous = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  const cancel = mock(() => {});
  globalThis.requestAnimationFrame = () => 7;
  globalThis.cancelAnimationFrame = cancel;
  try {
    await expect(frame(5)).rejects.toThrow("No animation frame");
    expect(cancel).toHaveBeenCalledWith(7);
  } finally {
    globalThis.requestAnimationFrame = previous.request;
    globalThis.cancelAnimationFrame = previous.cancel;
  }
});

test("a delivered native frame clears its timeout", async () => {
  const previous = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  let deliver: FrameRequestCallback | undefined;
  const cancel = mock(() => {});
  globalThis.requestAnimationFrame = (callback) => { deliver = callback; return 8; };
  globalThis.cancelAnimationFrame = cancel;
  try {
    const pending = frame(5);
    deliver!(0);
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    globalThis.requestAnimationFrame = previous.request;
    globalThis.cancelAnimationFrame = previous.cancel;
  }
});
