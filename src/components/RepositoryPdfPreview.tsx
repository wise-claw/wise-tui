import { useEffect, useRef, useState } from "react";
import { Button, Spin } from "antd";
import { WarningOutlined } from "@ant-design/icons";

/** 逐页渲染上限：再多的 PDF 也不该把面板变成几万像素的画布。 */
export const PDF_PREVIEW_MAX_PAGES = 60;

interface PdfRenderState {
  status: "loading" | "ready" | "error";
  totalPages?: number;
  message?: string;
}

interface Props {
  bytes: Uint8Array;
  /** pdf.js 不可用或渲染失败时的出口（系统默认应用）。 */
  onOpenExternal: () => void;
}

/**
 * PDF 预览：用 pdf.js 把页面画到 canvas，而不是把 blob 丢给 WebView 的内置阅读器。
 *
 * 原因：内嵌 PDF 依赖各平台 WebView 的 PDF 插件，成败不可控（空白时用户完全无从判断）；
 * 自己渲染只有「渲染成功」与「明确报错」两种结果，跨 WebView 表现一致。
 * 代价是没有文字选择与搜索——需要这些时用「用默认应用打开」。
 */
export function RepositoryPdfPreview({ bytes, onOpenExternal }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<PdfRenderState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    let destroyDocument: (() => void) | null = null;
    let activeRenderTask: { cancel: () => void } | null = null;
    const releaseHostCanvases = (container: HTMLDivElement | null) => {
      if (!container) return;
      for (const canvas of container.querySelectorAll("canvas")) {
        canvas.width = 0;
        canvas.height = 0;
      }
      container.replaceChildren();
    };
    const host = hostRef.current;
    releaseHostCanvases(host);
    setState({ status: "loading" });

    void (async () => {
      try {
        const [pdfjs, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

        // pdf.js 会接管（并分离）传入的 ArrayBuffer，必须给它一份拷贝，
        // 否则切换标签页回来再挂载时字节已被抽干。
        const data = new Uint8Array(bytes.byteLength);
        data.set(bytes);
        const documentTask = pdfjs.getDocument({ data });
        // v6 起销毁入口在 loadingTask 上（PDFDocumentProxy 只有 cleanup）；
        // 在 await 之前绑定，确保加载途中卸载也能中止 worker 解析并释放内存。
        destroyDocument = () => {
          void documentTask.destroy().catch(() => undefined);
        };
        const pdfDocument = await documentTask.promise;
        if (cancelled) return;

        const totalPages = pdfDocument.numPages;
        setState({ status: "ready", totalPages });
        const ratio = Math.min(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1, 2);
        const pageCount = Math.min(totalPages, PDF_PREVIEW_MAX_PAGES);
        for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
          if (cancelled) return;
          const page = await pdfDocument.getPage(pageNumber);
          let canvas: HTMLCanvasElement | null = null;
          let appended = false;
          try {
            if (cancelled) return;
            const baseViewport = page.getViewport({ scale: 1 });
            const hostWidth = hostRef.current?.clientWidth ?? 720;
            // 留出左右呼吸空间；窗口很窄时不低于 320 宽，允许横向滚动。
            const targetWidth = Math.max(320, hostWidth - 24);
            const viewport = page.getViewport({ scale: targetWidth / baseViewport.width });
            canvas = document.createElement("canvas");
            canvas.className = "app-document-preview__pdf-page";
            canvas.width = Math.floor(viewport.width * ratio);
            canvas.height = Math.floor(viewport.height * ratio);
            canvas.style.width = `${Math.floor(viewport.width)}px`;
            canvas.style.height = `${Math.floor(viewport.height)}px`;
            const context = canvas.getContext("2d");
            if (!context) throw new Error("无法创建画布上下文");
            // v6：canvas 为必填参数（canvasContext 仅作兼容），DPR 靠 transform 承担。
            const renderTask = page.render({
              canvas,
              canvasContext: context,
              viewport,
              transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
            });
            activeRenderTask = renderTask;
            await renderTask.promise;
            activeRenderTask = null;
            if (cancelled) return;
            if (hostRef.current) {
              hostRef.current.appendChild(canvas);
              appended = true;
            }
          } finally {
            activeRenderTask = null;
            if (!appended && canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
            page.cleanup();
          }
        }
      } catch (error) {
        if (cancelled) return;
        console.error("Failed to render PDF preview:", error);
        setState({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return () => {
      cancelled = true;
      try {
        activeRenderTask?.cancel();
      } catch {
        /* ignore */
      }
      activeRenderTask = null;
      destroyDocument?.();
      destroyDocument = null;
      releaseHostCanvases(host);
    };
  }, [bytes]);

  return (
    <div className="app-document-preview__pdf">
      {/* canvas 由 pdf.js 逐页追加，React 只管理下面这些状态节点，避免互相覆盖。 */}
      <div className="app-document-preview__pdf-pages" ref={hostRef} />
      {state.status === "loading" ? (
        <div className="app-file-editor-loading">
          <Spin size="small" description="渲染 PDF…" />
        </div>
      ) : null}
      {state.status === "error" ? (
        <div className="app-document-preview__unsupported">
          <p className="app-document-preview__unsupported-text">
            PDF 渲染失败（{state.message ?? "未知原因"}），可用默认应用打开。
          </p>
          <Button type="primary" onClick={onOpenExternal}>
            用默认应用打开
          </Button>
        </div>
      ) : null}
      {state.status === "ready" && (state.totalPages ?? 0) > PDF_PREVIEW_MAX_PAGES ? (
        <div className="app-document-preview__truncated">
          <WarningOutlined />
          <span>
            共 {state.totalPages} 页，预览只渲染前 {PDF_PREVIEW_MAX_PAGES} 页。
          </span>
        </div>
      ) : null}
    </div>
  );
}
