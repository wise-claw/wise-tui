import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ScreenshotResult } from "./screenshot";

const raw = { filename: "capture.png", mime: "image/png", base64Data: "b3JpZ2luYWw=" };
const edited: ScreenshotResult = { filename: "capture_marked.png", mime: "image/png", base64_data: "ZWRpdGVk" };
const invokeCapture = mock(async (_command: string): Promise<unknown> => raw);
const editor = mock(async (_image: ScreenshotResult, _next: () => Promise<ScreenshotResult | null>): Promise<ScreenshotResult | null> => edited);
const tauriCore = { ...await import("@tauri-apps/api/core") };
mock.module("@tauri-apps/api/core", () => ({ ...tauriCore, invoke: invokeCapture }));
mock.module("./screenshotEditor", () => ({ editScreenshot: editor }));

const { captureScreenshot, screenshotResultToImagePart } = await import("./screenshot");

describe("screenshot capture/editor boundary", () => {
  let errors: ReturnType<typeof spyOn>;
  let warnings: ReturnType<typeof spyOn>;
  beforeEach(() => {
    invokeCapture.mockReset(); invokeCapture.mockImplementation(async () => raw);
    editor.mockReset(); editor.mockImplementation(async () => edited);
    errors = spyOn(console, "error").mockImplementation(() => {});
    warnings = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { errors.mockRestore(); warnings.mockRestore(); });

  test("delivers the flattened editor result, accepting camelCase native payloads", async () => {
    expect(await captureScreenshot()).toEqual(edited);
    expect(invokeCapture).toHaveBeenCalledWith("capture_screenshot");
    expect(editor.mock.calls[0][0]).toEqual({ filename: raw.filename, mime: raw.mime, base64_data: raw.base64Data });
    expect(screenshotResultToImagePart(edited).dataUrl).toBe("data:image/png;base64,ZWRpdGVk");
  });

  test("keeps the singleton guard until editing finishes, then allows a new capture", async () => {
    let finish!: (image: ScreenshotResult | null) => void;
    editor.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = captureScreenshot();
    for (let i = 0; i < 10 && !finish; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await captureScreenshot()).toBeNull();
    expect(invokeCapture).toHaveBeenCalledTimes(1);
    finish(edited);
    expect(await first).toEqual(edited);
    expect(await captureScreenshot()).toEqual(edited);
    expect(invokeCapture).toHaveBeenCalledTimes(2);
  });

  test("scroll continuation calls raw capture without recursively opening an editor", async () => {
    editor.mockImplementationOnce(async (_image, captureNext) => {
      const next = await captureNext();
      expect(next?.base64_data).toBe(raw.base64Data);
      return edited;
    });
    expect(await captureScreenshot()).toEqual(edited);
    expect(invokeCapture).toHaveBeenCalledTimes(2);
    expect(editor).toHaveBeenCalledTimes(1);
  });

  test("canceling the editor adds no image and releases the capture guard", async () => {
    editor.mockImplementationOnce(async () => null);
    expect(await captureScreenshot()).toBeNull();
    expect(await captureScreenshot()).toEqual(edited);
  });

  test("capture failure releases the guard and never opens the editor", async () => {
    invokeCapture.mockImplementationOnce(async () => { throw new Error("cancelled"); });
    expect(await captureScreenshot()).toBeNull();
    expect(editor).not.toHaveBeenCalled();
    expect(await captureScreenshot()).toEqual(edited);
  });

  test("invalid native data never opens a broken editor", async () => {
    invokeCapture.mockImplementationOnce(async () => ({ filename: "missing.png" }));
    expect(await captureScreenshot()).toBeNull();
    expect(editor).not.toHaveBeenCalled();
  });
});
