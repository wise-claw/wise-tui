import { invoke } from "@tauri-apps/api/core";
import type { ImageAttachmentPart } from "../types";

export interface ScreenshotResult {
  filename: string;
  mime: string;
  base64_data: string;
}

function pickBase64Payload(raw: Record<string, unknown>): string | null {
  const a = raw.base64_data;
  const b = raw.base64Data;
  if (typeof a === "string" && a.length > 0) return a;
  if (typeof b === "string" && b.length > 0) return b;
  return null;
}

/** 将 Rust 返回的截屏数据转为会话附件结构 */
export function screenshotResultToImagePart(result: ScreenshotResult): ImageAttachmentPart {
  const mime = result.mime?.trim() || "image/png";
  const b64 = result.base64_data.replace(/\s/g, "");
  const dataUrl = `data:${mime};base64,${b64}`;
  return {
    type: "image",
    id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    filename: result.filename,
    mime,
    dataUrl,
  };
}

let captureInFlight = false;

/** Raw capture is also used by the editor for subsequent scrolling frames. */
async function captureRawScreenshot(): Promise<ScreenshotResult | null> {
  const raw = await invoke<Record<string, unknown>>("capture_screenshot");
  const base64_data = pickBase64Payload(raw);
  if (!base64_data) throw new Error("截屏没有返回图片数据，请重新截屏。");
  return {
    filename: typeof raw.filename === "string" && raw.filename ? raw.filename : "screenshot.png",
    mime: typeof raw.mime === "string" && raw.mime ? raw.mime : "image/png",
    base64_data,
  };
}

/** Select an area, annotate/stitch it, then deliver one flattened PNG attachment. */
export async function captureScreenshot(): Promise<ScreenshotResult | null> {
  if (captureInFlight) {
    console.warn("[screenshot] capture already in flight, skip duplicate invoke");
    return null;
  }
  captureInFlight = true;
  try {
    const result = await captureRawScreenshot();
    if (!result) return null;
    const { editScreenshot } = await import("./screenshotEditor");
    return await editScreenshot(result, captureRawScreenshot);
  } catch (err) {
    console.error("[screenshot] invoke failed:", err);
    return null;
  } finally {
    captureInFlight = false;
  }
}
