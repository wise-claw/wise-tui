import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mountRenderedMermaidDiagram } from "./mermaidViewerUi";
import { handleMermaidZoomAction } from "./mermaidDiagramViewport";

describe("mountRenderedMermaidDiagram toolbar actions", () => {
  let domWindow: Window;
  let savedDocument: unknown;
  let savedWindow: unknown;
  let savedGetComputedStyle: unknown;

  beforeEach(() => {
    savedDocument = globalThis.document;
    savedWindow = globalThis.window;
    savedGetComputedStyle = globalThis.getComputedStyle;
    domWindow = new Window();
    globalThis.document = domWindow.document as unknown as Document;
    globalThis.window = domWindow as unknown as Window & typeof globalThis;
    globalThis.getComputedStyle = domWindow.getComputedStyle.bind(domWindow);
  });

  afterEach(() => {
    domWindow.close();
    globalThis.document = savedDocument as Document;
    globalThis.window = savedWindow as Window & typeof globalThis;
    globalThis.getComputedStyle = savedGetComputedStyle as typeof globalThis.getComputedStyle;
  });

  test("binds zoom controls without a markdown host container", () => {
    const block = document.createElement("div");
    block.className = "app-markdown-mermaid";
    document.body.appendChild(block);

    mountRenderedMermaidDiagram(
      block,
      '<svg viewBox="0 0 100 100" width="100" height="100"><rect width="100" height="100"/></svg>',
    );

    const zoomIn = block.querySelector<HTMLButtonElement>('[data-mermaid-action="zoom-in"]');
    expect(zoomIn).not.toBeNull();
    expect(block.getAttribute("data-mermaid-zoom")).toBe("1.000");

    zoomIn?.click();
    expect(handleMermaidZoomAction(block, "zoom-in")).toBe(true);
    expect(Number.parseFloat(block.getAttribute("data-mermaid-zoom") ?? "1")).toBeGreaterThan(1);
  });

  test("toggles between rendered diagram and mermaid source view and exposes svg download", () => {
    const block = document.createElement("div");
    block.className = "app-markdown-mermaid";
    const sourceEl = document.createElement("pre");
    sourceEl.className = "app-markdown-mermaid__source";
    sourceEl.textContent = "flowchart TD\n  A --> B";
    block.appendChild(sourceEl);
    document.body.appendChild(block);

    mountRenderedMermaidDiagram(
      block,
      '<svg viewBox="0 0 100 100" width="100" height="100"><rect width="100" height="100"/></svg>',
    );

    const toggleBtn = block.querySelector<HTMLButtonElement>('[data-mermaid-action="toggle-source"]');
    const downloadBtn = block.querySelector<HTMLButtonElement>('[data-mermaid-action="download-svg"]');
    expect(toggleBtn).not.toBeNull();
    expect(downloadBtn).not.toBeNull();

    toggleBtn?.click();
    expect(block.classList.contains("app-markdown-mermaid--source-view")).toBe(true);
    expect(block.querySelector<HTMLElement>(".app-markdown-mermaid__source")?.hidden).toBe(false);

    toggleBtn?.click();
    expect(block.classList.contains("app-markdown-mermaid--source-view")).toBe(false);
    expect(block.querySelector<HTMLElement>(".app-markdown-mermaid__source")?.hidden).toBe(true);
  });
});
