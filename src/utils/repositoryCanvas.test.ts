import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  buildRepositoryCanvasDocument,
  isRepositoryCanvasPath,
  REPOSITORY_CANVAS_KEYDOWN_MESSAGE,
  repositoryCanvasKeydownFromMessage,
} from "./repositoryCanvas";

describe("repository Canvas documents", () => {
  test("recognizes browser artifacts without treating source modules as runnable pages", () => {
    for (const path of ["diagram.SVG", "产品方案.md", "design.MARKDOWN"]) {
      expect(isRepositoryCanvasPath(path)).toBe(true);
    }
    for (const path of ["output/demo.html", "demo.HTM", "app.tsx", "demo.html.ts", "image.png"]) {
      expect(isRepositoryCanvasPath(path)).toBe(false);
    }
  });

  test("keeps full documents and scripts behind the first CSP and fixed base", () => {
    const win = new Window({ settings: { enableJavaScriptEvaluation: false } });
    const source = '<!doctype html><html><head><base href="http://localhost:16088/"><style>body{color:red}</style></head><body><button>运行</button><script>window.example=1</script></body></html>';
    win.document.write(buildRepositoryCanvasDocument(source));
    expect(win.document.querySelector("button")?.textContent).toBe("运行");
    expect(win.document.querySelector("script")?.textContent).toBe("window.example=1");
    expect(win.document.querySelector("base")?.href).toBe("https://canvas.invalid/");
    const policy = win.document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain("unsafe-eval");
    win.happyDOM.abort();
  });

  test("appends a syntactically valid shortcut forwarder after artifact content", () => {
    const html = buildRepositoryCanvasDocument("<button>运行</button>");
    expect(html.indexOf("<button>运行</button>")).toBeLessThan(html.indexOf(REPOSITORY_CANVAS_KEYDOWN_MESSAGE));
    expect(html).toContain("parent.postMessage");
    const forwarder = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    expect(() => new Function(forwarder)).not.toThrow();
  });

  test("parses only well-formed forwarded keydown messages", () => {
    expect(repositoryCanvasKeydownFromMessage(null)).toBeNull();
    expect(repositoryCanvasKeydownFromMessage(REPOSITORY_CANVAS_KEYDOWN_MESSAGE)).toBeNull();
    expect(repositoryCanvasKeydownFromMessage({ type: "other", key: "w", code: "KeyW" })).toBeNull();
    expect(repositoryCanvasKeydownFromMessage({ type: REPOSITORY_CANVAS_KEYDOWN_MESSAGE, key: "w" })).toBeNull();
    expect(
      repositoryCanvasKeydownFromMessage({ type: REPOSITORY_CANVAS_KEYDOWN_MESSAGE, key: "w", code: "KeyW", metaKey: true, ctrlKey: "yes" }),
    ).toEqual({ key: "w", code: "KeyW", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
  });
});
