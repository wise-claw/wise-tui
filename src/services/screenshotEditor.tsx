import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App as AntdApp, ConfigProvider } from "antd";
import type { ComponentProps } from "react";
import ScreenshotEditor from "../components/ScreenshotEditor";
import type { ScreenshotResult } from "./screenshot";
import { useAppTheme } from "../stores/appThemeStore";
import { buildAppThemeConfig } from "../constants/appThemeTokens";
import { setScreenshotEditorOpen } from "../stores/screenshotEditorStore";
import type { ScreenshotAnalysis } from "../utils/screenshotAnalysis";

function ThemedScreenshotEditor(props: ComponentProps<typeof ScreenshotEditor>) {
  const { dark, skin } = useAppTheme();
  return <ConfigProvider theme={{ ...buildAppThemeConfig(dark, skin), cssVar: { prefix: "ant" } }}>
    <AntdApp><ScreenshotEditor {...props} /></AntdApp>
  </ConfigProvider>;
}

export function editScreenshot(
  screenshot: ScreenshotResult,
  captureNext: () => Promise<ScreenshotResult | null>,
): Promise<ScreenshotResult | null> {
  const focusEditor = async () => {
    try {
      const currentWindow = getCurrentWindow();
      await currentWindow.show();
      await currentWindow.setFocus();
    } catch (error) { console.warn("[screenshot] could not focus editor", error); }
  };
  void focusEditor();
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host, { onUncaughtError: (error) => {
      console.error("[screenshot] editor failed", error);
      close(null);
    } });
    setScreenshotEditorOpen(true);
    let closed = false;
    const close = (result: ScreenshotResult | null) => {
      if (closed) return;
      closed = true;
      // Unmount outside the component's event/render cycle.
      queueMicrotask(() => {
        root.unmount(); host.remove();
        setScreenshotEditorOpen(false);
        if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
        resolve(result);
      });
    };
    root.render(<ThemedScreenshotEditor screenshot={screenshot} captureNext={async () => {
      try { return await captureNext(); }
      finally { await focusEditor(); }
    }} onClose={close}
      copyImage={(image) => invoke("copy_screenshot_png", { base64Data: image.base64_data })}
      analyzeImage={(image) => invoke<ScreenshotAnalysis>("analyze_screenshot", { base64Data: image.base64_data })}
      saveImage={async (image) => {
        const path = await save({ defaultPath: image.filename, filters: [{ name: "PNG 图片", extensions: ["png"] }] });
        if (!path) return false;
        await invoke("save_screenshot_png", { path, base64Data: image.base64_data });
        return true;
      }}
    />);
  });
}
