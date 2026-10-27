import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AimOutlined, ArrowUpOutlined, BorderOutlined, CheckOutlined, CloseOutlined, CopyOutlined, DownloadOutlined, RedoOutlined, ScissorOutlined, UndoOutlined, VerticalAlignBottomOutlined } from "@ant-design/icons";
import type { ScreenshotResult } from "../../services/screenshot";
import {
  MAX_SCREENSHOT_PIXELS, loadScreenshotCanvas, renderScreenshot, screenshotAnnotationPath, screenshotPoint,
  stitchScreenshotFrames, type ScreenshotAnnotation,
} from "../../utils/screenshotEditing";
import { clampScreenshotRect, cropScreenshotDocument, pickScreenshotCandidate, screenshotRectContains, screenshotRectFromPoints, screenshotSmartCandidates, type ScreenshotAnalysis, type ScreenshotCandidate, type ScreenshotRect } from "../../utils/screenshotAnalysis";
import "./index.css";

interface Props {
  screenshot: ScreenshotResult;
  captureNext: () => Promise<ScreenshotResult | null>;
  saveImage: (result: ScreenshotResult) => Promise<boolean>;
  copyImage: (result: ScreenshotResult) => Promise<void>;
  analyzeImage: (result: ScreenshotResult) => Promise<ScreenshotAnalysis>;
  onClose: (result: ScreenshotResult | null) => void;
}
interface EditorDocument {
  base: HTMLCanvasElement;
  lastFrame: HTMLCanvasElement;
  url: string;
  annotations: ScreenshotAnnotation[];
  frames: number;
}
const COLORS = [ ["红色", "#ef4444"], ["黄色", "#eab308"], ["绿色", "#22c55e"], ["蓝色", "#3b82f6"], ["黑色", "#171717"], ["白色", "#ffffff"] ];
type Corner = "nw" | "ne" | "sw" | "se";
interface SelectionGesture {
  pointerId: number;
  start: { x: number; y: number };
  original: ScreenshotRect | null;
  corner: Corner | null;
  candidate: ScreenshotCandidate | null;
}

export default function ScreenshotEditor({ screenshot, captureNext, saveImage, copyImage, analyzeImage, onClose }: Props) {
  const [history, setHistory] = useState<EditorDocument[]>([]);
  const [cursor, setCursor] = useState(0);
  const [tool, setTool] = useState<ScreenshotAnnotation["kind"] | "select">("rectangle");
  const [color, setColor] = useState(COLORS[0][1]);
  const [width, setWidth] = useState(4);
  const [draft, setDraft] = useState<ScreenshotAnnotation | null>(null);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [analyzing, setAnalyzing] = useState(false);
  const [candidates, setCandidates] = useState<ScreenshotCandidate[]>([]);
  const [selection, setSelection] = useState<ScreenshotRect | null>(null);
  const [hovered, setHovered] = useState<ScreenshotCandidate | null>(null);
  const analysisCache = useRef(new WeakMap<HTMLCanvasElement, ScreenshotAnalysis>());
  const selectionGesture = useRef<SelectionGesture | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ pointerId: number; mark: ScreenshotAnnotation } | null>(null);
  const alive = useRef(true);
  const doc = history[cursor];
  const locked = busy || analyzing;

  useEffect(() => {
    const cached = doc?.base ? analysisCache.current.get(doc.base) : null;
    setCandidates(cached ? screenshotSmartCandidates(cached) : []); setSelection(null); setHovered(null);
  }, [doc?.base]);

  const selectArea = (area: ScreenshotRect | null) => {
    setSelection(area); setHovered(null);
  };

  const startSmartSelection = async () => {
    if (!doc || locked) return;
    setAnalyzing(true); setNotice("正在识别文字块和内容边界…");
    try {
      const recognized = analysisCache.current.get(doc.base) ?? await analyzeImage({ filename: "recognition.png", mime: "image/png", base64_data: doc.url.split(",")[1] });
      if (!alive.current) return;
      if (recognized.width !== doc.base.width || recognized.height !== doc.base.height || !Array.isArray(recognized.lines) || !Array.isArray(recognized.regions)) {
        throw new Error("智能框选结果与截图尺寸不一致，请重试。");
      }
      analysisCache.current.set(doc.base, recognized);
      const regions = screenshotSmartCandidates(recognized);
      setCandidates(regions);
      setTool("select");
      setNotice(regions.length ? "悬停预览、点击吸附；按住 Alt 可选择单行，也可以拖动手动框选。" : "未识别到可吸附的内容，可直接拖动手动框选。");
    } catch (error) {
      if (alive.current) { setNotice(String(error)); setTool("select"); }
    } finally { if (alive.current) setAnalyzing(false); }
  };

  useEffect(() => {
    alive.current = true;
    dialog.current?.focus();
    void loadScreenshotCanvas(`data:${screenshot.mime};base64,${screenshot.base64_data}`).then((base) => {
      if (alive.current) setHistory([{ base, lastFrame: base, url: base.toDataURL("image/png"), annotations: [], frames: 1 }]);
    }).catch((error: unknown) => { if (alive.current) setNotice(String(error)); });
    return () => { alive.current = false; };
  }, [screenshot]);

  const commit = (next: EditorDocument) => {
    const items = [...history.slice(0, cursor + 1), next];
    const retainedPixels = () => [...new Set(items.flatMap((item) => [item.base, item.lastFrame]))]
      .reduce((total, canvas) => total + canvas.width * canvas.height, 0);
    // Long captures otherwise retain every full-size intermediate canvas.
    while (items.length > 1 && (items.length > 60 || retainedPixels() > MAX_SCREENSHOT_PIXELS * 2)) items.shift();
    setHistory(items);
    setCursor(items.length - 1);
    setNotice("");
  };
  const undo = () => { if (!locked) { setDraft(null); gesture.current = null; selectionGesture.current = null; setCursor((value) => Math.max(0, value - 1)); } };
  const redo = () => { if (!locked) setCursor((value) => Math.min(history.length - 1, value + 1)); };
  const result = (): ScreenshotResult => {
    if (!doc) throw new Error("图片尚未加载。");
    const canvas = renderScreenshot(doc.base, doc.annotations);
    return { filename: screenshot.filename.replace(/\.[^.]+$/, "") + (doc.frames > 1 ? "_long" : "_marked") + ".png", mime: "image/png", base64_data: canvas.toDataURL("image/png").split(",")[1] };
  };
  const finish = () => {
    if (locked || !doc || gesture.current || selectionGesture.current) return;
    try { onClose(result()); } catch (error) { setNotice(String(error)); }
  };

  // Capture keyboard events before workspace shortcuts; keep focus within the editor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (hidden) {
        if (event.key === "Escape" && countdown !== null) {
          event.preventDefault(); event.stopImmediatePropagation(); setCountdown(null); setBusy(false); setHidden(false);
        }
        return;
      }
      event.stopImmediatePropagation();
      const editingText = ["INPUT", "TEXTAREA", "SELECT"].includes((event.target as HTMLElement)?.tagName);
      if (event.key === "Escape") {
        event.preventDefault();
        if (!locked && selection) selectArea(null);
        else if (!busy) onClose(null);
      }
      if (!editingText && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault(); if (event.shiftKey) redo(); else undo();
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); finish(); }
      if (!locked && !event.metaKey && !event.ctrlKey && !editingText) {
        if (event.key.toLowerCase() === "r") setTool("rectangle");
        if (event.key.toLowerCase() === "a") setTool("arrow");
        if (event.key.toLowerCase() === "s") { event.preventDefault(); void startSmartSelection(); }
      }
      if (event.key === "Tab") {
        const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled)") ?? []);
        const first = controls[0]; const last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) { event.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const point = (event: ReactPointerEvent<SVGSVGElement>) => screenshotPoint(
    { x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), doc.base,
  );
  const pointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!doc || locked || event.button !== 0 || gesture.current || selectionGesture.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const start = point(event);
    if (tool === "select") {
      const corner = (event.target as Element).getAttribute("data-selection-corner") as Corner | null;
      selectionGesture.current = { pointerId: event.pointerId, start, original: selection && (corner || screenshotRectContains(selection, start)) ? selection : null, corner, candidate: pickScreenshotCandidate(candidates, start, event.altKey) };
      return;
    }
    const mark = { kind: tool, start, end: start, color, width };
    gesture.current = { pointerId: event.pointerId, mark };
    setDraft(mark);
  };
  const pointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const selecting = selectionGesture.current;
    if (selecting && event.pointerId === selecting.pointerId) {
      const currentPoint = point(event);
      if (Math.hypot(currentPoint.x - selecting.start.x, currentPoint.y - selecting.start.y) < 3) return;
      const original = selecting.original;
      let area: ScreenshotRect;
      if (original && selecting.corner) {
        const anchor = { x: selecting.corner.includes("w") ? original.x + original.width : original.x, y: selecting.corner.includes("n") ? original.y + original.height : original.y };
        area = screenshotRectFromPoints(anchor, currentPoint);
      } else if (original) {
        area = { ...original, x: Math.max(0, Math.min(doc.base.width - original.width, original.x + currentPoint.x - selecting.start.x)), y: Math.max(0, Math.min(doc.base.height - original.height, original.y + currentPoint.y - selecting.start.y)) };
      } else area = screenshotRectFromPoints(selecting.start, currentPoint);
      selectArea(clampScreenshotRect(area, doc.base));
      return;
    }
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) {
      if (doc && tool === "select" && !locked) setHovered(pickScreenshotCandidate(candidates, point(event), event.altKey));
      return;
    }
    current.mark = { ...current.mark, end: point(event) };
    setDraft(current.mark);
  };
  const cancelGesture = () => { gesture.current = null; selectionGesture.current = null; setDraft(null); };
  const pointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const selecting = selectionGesture.current;
    if (selecting && event.pointerId === selecting.pointerId) {
      const end = point(event);
      if (Math.hypot(end.x - selecting.start.x, end.y - selecting.start.y) < 3 && !selecting.original) {
        selectArea(selecting.candidate);
        if (!selecting.candidate) setNotice("此处没有可吸附的内容，请拖动手动框选。");
      }
      cancelGesture();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const mark = { ...current.mark, end: point(event) };
    const dx = Math.abs(mark.end.x - mark.start.x); const dy = Math.abs(mark.end.y - mark.start.y);
    if (mark.kind === "rectangle" ? dx >= 3 && dy >= 3 : Math.hypot(dx, dy) >= 5) commit({ ...doc, annotations: [...doc.annotations, mark] });
    cancelGesture();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  // Leave time to switch to and scroll the target app before native area selection.
  useEffect(() => {
    if (countdown === null) return;
    if (countdown > 0) {
      const timer = window.setTimeout(() => setCountdown(countdown - 1), 1000);
      return () => window.clearTimeout(timer);
    }
    setCountdown(null);
    void (async () => {
      try {
        // Flush the disappearing countdown before the system captures the screen.
        // Timers still run when the target app occludes Wise; rAF may pause there.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
        if (!alive.current) return;
        const next = await captureNext();
        if (!next || !alive.current) return;
        const frame = await loadScreenshotCanvas(`data:${next.mime};base64,${next.base64_data}`);
        if (!alive.current) return;
        const base = stitchScreenshotFrames(doc.base, doc.lastFrame, frame);
        commit({ ...doc, base, lastFrame: frame, url: base.toDataURL("image/png"), frames: doc.frames + 1 });
      } catch (error) { if (alive.current) setNotice(String(error)); }
      finally { if (alive.current) { setBusy(false); setHidden(false); dialog.current?.focus(); } }
    })();
  // The document is locked for the entire countdown and capture.
  }, [countdown]);

  const startScrollCapture = () => {
    if (locked || !doc) return;
    cancelGesture(); setBusy(true); setHidden(true); setCountdown(5);
  };
  // Escape cancels the countdown without discarding the current document.
  useEffect(() => {
    if (!hidden && !busy) dialog.current?.focus();
  }, [hidden, countdown, busy]);

  const exportImage = async (kind: "copy" | "save") => {
    if (!doc || locked) return;
    setBusy(true);
    try {
      const image = result();
      if (kind === "copy") { await copyImage(image); setNotice("已复制图片"); }
      else if (await saveImage(image)) setNotice("已保存 PNG");
    } catch (error) { setNotice(String(error)); }
    finally { if (alive.current) setBusy(false); }
  };

  const cropSelection = () => {
    if (!selection || !doc || locked) return;
    const cropped = cropScreenshotDocument(doc.base, doc.annotations, selection);
    commit({ ...doc, ...cropped, lastFrame: cropped.base, url: cropped.base.toDataURL("image/png") });
  };

  return (
    <div className={`screenshot-editor-backdrop${hidden ? " screenshot-editor-backdrop--hidden" : ""}`}>
      <div className="screenshot-editor" role="dialog" aria-modal="true" aria-labelledby="screenshot-editor-title" aria-describedby="screenshot-editor-help" tabIndex={-1} ref={dialog}>
        <header className="screenshot-editor-header">
          <div><strong id="screenshot-editor-title">截屏标注</strong><span>{doc ? `${doc.base.width} × ${doc.base.height} 像素${doc.frames > 1 ? ` · 已拼接 ${doc.frames} 屏` : ""}` : "正在加载图片…"}</span></div>
          <button type="button" aria-label="取消截屏" title="取消（Esc）" disabled={busy} onClick={() => onClose(null)}><CloseOutlined /></button>
        </header>
        <div className="screenshot-editor-toolbar" role="toolbar" aria-label="截屏工具">
          <button type="button" aria-pressed={tool === "select"} disabled={locked || !doc} title="智能框选（S）" onClick={() => void startSmartSelection()}><AimOutlined />{analyzing ? "识别中…" : "智能框选"}</button>
          <button type="button" aria-pressed={tool === "rectangle"} disabled={locked} title="画框（R）" onClick={() => setTool("rectangle")}><BorderOutlined />画框</button>
          <button type="button" aria-pressed={tool === "arrow"} disabled={locked} title="箭头（A）" onClick={() => setTool("arrow")}><ArrowUpOutlined className="screenshot-arrow-icon" />箭头</button>
          <span className="screenshot-editor-divider" />
          <div className="screenshot-editor-colors" role="group" aria-label="标注颜色">{COLORS.map(([label, value]) => <button type="button" key={value} className="screenshot-editor-swatch" style={{ backgroundColor: value }} aria-label={label} aria-pressed={color === value} title={label} disabled={locked} onClick={() => setColor(value)} />)}</div>
          <label className="screenshot-editor-line-width">线宽<select aria-label="标注线宽" value={width} disabled={locked} onChange={(e) => setWidth(Number(e.target.value))}>{[2, 4, 6, 8].map((value) => <option key={value} value={value}>{value} px</option>)}</select></label>
          <span className="screenshot-editor-divider" />
          <button type="button" aria-label="撤销" title="撤销（⌘/Ctrl Z）" disabled={locked || cursor === 0} onClick={undo}><UndoOutlined /></button>
          <button type="button" aria-label="重做" title="重做（⌘/Ctrl Shift Z）" disabled={locked || cursor >= history.length - 1} onClick={redo}><RedoOutlined /></button>
          <button type="button" disabled={locked || !doc} onClick={startScrollCapture}><VerticalAlignBottomOutlined />滚动截屏</button>
          <button type="button" className="screenshot-editor-zoom" disabled={locked} onClick={() => setZoom(zoom === "fit" ? "actual" : "fit")}>{zoom === "fit" ? "原始大小" : "适应宽度"}</button>
        </div>
        <p id="screenshot-editor-help" className="screenshot-editor-help">{tool === "select" ? "悬停预览文字块或矩形区域，点击吸附；按住 Alt 选择单行。可拖动框选、移动选区或拖拽四角调整，Esc 清除选区。" : "拖动画框或箭头。滚动截屏会留出 5 秒切换页面、向下滚动，再框选相同内容区域。F4 可直接框选文字并复制。"}</p>
        {(tool === "select" || selection) && <div className="screenshot-editor-selection-actions" aria-label="选区操作">
          <span>{selection ? `选区 ${selection.width} × ${selection.height} 像素` : "点击内容吸附，或拖动鼠标手动框选"}</span>
          <button type="button" disabled={locked || !selection} onClick={cropSelection}><ScissorOutlined />裁剪选区</button>
          <button type="button" disabled={locked || !selection} onClick={() => selectArea(null)}>清除选区</button>
        </div>}
        <div className="screenshot-editor-body">
          <div className="screenshot-editor-viewport">
          {doc && <div className={`screenshot-editor-image${zoom === "actual" ? " screenshot-editor-image--actual" : ""}`} style={{ width: doc.base.width, aspectRatio: `${doc.base.width} / ${doc.base.height}` }}>
            <img src={doc.url} alt="待标注截屏" draggable={false} />
            <svg viewBox={`0 0 ${doc.base.width} ${doc.base.height}`} aria-label={tool === "select" ? "智能框选内容区域" : "在图片上拖动以添加标注"} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={cancelGesture} onLostPointerCapture={cancelGesture} onPointerLeave={() => setHovered(null)}>
              {[...doc.annotations, ...(draft ? [draft] : [])].map((mark, index) => <path key={index} d={screenshotAnnotationPath(mark)} stroke={mark.color} strokeWidth={mark.width} fill="none" strokeLinecap="round" strokeLinejoin="round" />)}
              {tool === "select" && hovered && !selectionGesture.current && <rect className="screenshot-editor-smart-hover" x={hovered.x} y={hovered.y} width={hovered.width} height={hovered.height} vectorEffect="non-scaling-stroke" />}
              {selection && <>
                <path d={`M 0 0 H ${doc.base.width} V ${doc.base.height} H 0 Z M ${selection.x} ${selection.y} h ${selection.width} v ${selection.height} h ${-selection.width} Z`} fill="#000" fillRule="evenodd" opacity="0.3" />
                <rect className="screenshot-editor-selection" x={selection.x} y={selection.y} width={selection.width} height={selection.height} vectorEffect="non-scaling-stroke" />
                {tool === "select" && (["nw", "ne", "sw", "se"] as Corner[]).map((corner) => {
                  const size = zoom === "actual" ? 8 : Math.max(8, doc.base.width / 80);
                  return <rect key={corner} data-selection-corner={corner} className="screenshot-editor-selection-handle" x={selection.x + (corner.includes("e") ? selection.width : 0) - size / 2} y={selection.y + (corner.includes("s") ? selection.height : 0) - size / 2} width={size} height={size} vectorEffect="non-scaling-stroke" />;
                })}
              </>}
            </svg>
          </div>}
          </div>
        </div>
        <footer className="screenshot-editor-footer">
          <span role="status" aria-live="polite">{notice || "支持多次续截与撤销；完成后添加到当前会话。"}</span>
          <button type="button" disabled={locked || !doc} onClick={() => void exportImage("copy")}><CopyOutlined />复制</button>
          <button type="button" disabled={locked || !doc} onClick={() => void exportImage("save")}><DownloadOutlined />保存 PNG</button>
          <button type="button" className="screenshot-editor-done" disabled={locked || !doc} onClick={finish}><CheckOutlined />完成</button>
        </footer>
      </div>
      {hidden && countdown !== null && <div className="screenshot-editor-countdown" role="status">{countdown || "即将"} 秒后框选下一屏 · 请先切换页面并向下滚动<button type="button" onClick={() => { setCountdown(null); setBusy(false); setHidden(false); }}>取消续截</button></div>}
    </div>
  );
}
