import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  buildRepositoryCanvasDocument,
  isFullHtmlDocument,
  isHtmlCanvasPath,
  isRepositoryCanvasPath,
  REPOSITORY_CANVAS_KEYDOWN_MESSAGE,
  repositoryCanvasKeydownFromMessage,
} from "./repositoryCanvas";

describe("repository Canvas documents", () => {
  test("recognizes browser artifacts without treating source modules as runnable pages", () => {
    for (const path of ["diagram.SVG", "产品方案.md", "design.MARKDOWN", "output/demo.html", "demo.HTM"]) {
      expect(isRepositoryCanvasPath(path)).toBe(true);
    }
    for (const path of ["app.tsx", "demo.html.ts", "image.png"]) {
      expect(isRepositoryCanvasPath(path)).toBe(false);
    }
  });

  test("tells whole pages apart from Markdown documents", () => {
    expect(isHtmlCanvasPath("report.html")).toBe(true);
    expect(isHtmlCanvasPath("report.htm")).toBe(true);
    expect(isHtmlCanvasPath("report.md")).toBe(false);
    expect(isFullHtmlDocument("<!doctype html><html></html>")).toBe(true);
    expect(isFullHtmlDocument("<html lang='zh'><body>x</body></html>")).toBe(true);
    expect(isFullHtmlDocument("<header>片段</header>")).toBe(false);
    expect(isFullHtmlDocument("<div>片段</div>")).toBe(false);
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

  test("renders a generated HTML report with its own head and body attributes", () => {
    const win = new Window({ settings: { enableJavaScriptEvaluation: false } });
    const source = [
      "<!doctype html>",
      '<html lang="zh-CN">',
      "<head><title>AI 创业项目</title><style>.hero{background:#f5f5f0}</style></head>",
      '<body class="report theme-dark">',
      '<section class="hero"><h1>十个跑通的 AI 创业项目</h1></section>',
      "</body>",
      "</html>",
    ].join("");
    win.document.write(buildRepositoryCanvasDocument(source));
    expect(win.document.title).toBe("AI 创业项目");
    expect(win.document.documentElement.getAttribute("lang")).toBe("zh-CN");
    expect(win.document.body.className).toBe("report theme-dark");
    expect(win.document.querySelector(".hero h1")?.textContent).toBe("十个跑通的 AI 创业项目");
    expect(win.document.querySelector("style")?.textContent).toContain(".hero{background:#f5f5f0}");
    // 沙箱壳只加一次，不能把整页再套进一层 body。
    expect(win.document.querySelectorAll("body")).toHaveLength(1);
    expect(win.document.querySelector("head base")?.getAttribute("href")).toBe("https://canvas.invalid/");
    win.happyDOM.abort();
  });

  test("wraps fragments and headless html into the sandbox shell", () => {
    const fragment = buildRepositoryCanvasDocument("<div>片段</div>");
    expect(fragment).toContain("<body><div>片段</div>");
    const headless = buildRepositoryCanvasDocument("<!doctype html><div>无 html 壳</div>");
    expect(headless.startsWith("<!doctype html><head>")).toBe(true);
    expect(headless).toContain("<div>无 html 壳</div>");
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
