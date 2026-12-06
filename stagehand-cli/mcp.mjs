/**
 * Native stdio MCP Server for Wise Browse (`wise browse mcp` / `wise-browse --mcp`).
 * Zero extra npm dependencies; talks directly to the shared browser daemon over Unix socket
 * so host agents get zero-cold-start tool calls, `@eN` deterministic refs, batch execution,
 * and inline screenshot image blocks.
 */
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveBrowseUrl } from "./argv.mjs";

const SERVER_INFO = { name: "wise-browse", version: "0.2.0" };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export const MCP_TOOLS = [
  {
    name: "browser_open",
    description: "Open a URL or site alias (e.g. 'github', 'https://example.com') in the browser.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL or site alias" },
        waitUntil: { type: "string", enum: ["load", "domcontentloaded", "networkidle"] },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description: "Capture a compact accessibility tree with deterministic @e1/@e2 element refs for click/fill/select.",
    inputSchema: {
      type: "object",
      properties: {
        interactive: { type: "boolean", description: "Return only interactive elements (recommended for fast forms/actions)" },
        filter: { type: "string", description: "Optional keyword filter on role, name, or URL" },
        includeIframes: { type: "boolean", description: "Include iframe accessibility trees" },
        diff: { type: "boolean", description: "Return only +/- line diff compared to previous snapshot on this tab to save tokens" },
        maxNodes: { type: "number", description: "Maximum number of @ref nodes (default 400)" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_click",
    description: "Click an element using a @eN ref from browser_snapshot or a CSS/XPath selector.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Element ref (e.g. '@e3') or selector" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["target"],
    },
  },
  {
    name: "browser_fill",
    description: "Fill an input/textarea using a @eN ref from browser_snapshot or a selector.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Element ref (e.g. '@e2') or selector" },
        value: { type: "string", description: "Text value to fill" },
        pressEnter: { type: "boolean", description: "Press Enter after filling" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["target", "value"],
    },
  },
  {
    name: "browser_select",
    description: "Select an option on a dropdown using a @eN ref or selector.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Element ref or selector" },
        value: { type: "string", description: "Option value or label" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["target", "value"],
    },
  },
  {
    name: "browser_type",
    description: "Type text with keyboard events into the focused element or a specific target.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to type" },
        target: { type: "string", description: "Optional element ref or selector" },
        delay: { type: "number", description: "Optional per-key delay in ms" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["text"],
    },
  },
  {
    name: "browser_press",
    description: "Press a keyboard key (e.g. 'Enter', 'Escape', 'Tab').",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["key"],
    },
  },
  {
    name: "browser_batch",
    description: "Execute multiple browser steps sequentially in one round-trip (e.g. fill + fill + click + wait).",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Array of step objects, e.g. [{\"fill\":\"@e1\",\"value\":\"abc\"},{\"click\":\"@e2\"},{\"wait\":300}]",
          items: { type: "object" },
        },
        stopOnFail: { type: "boolean", description: "Stop immediately on first failed step (default true)" },
        traceOnFail: { type: "boolean", description: "Automatically capture a failure trace bundle (screenshot + snapshot + diagnostics) if a step fails" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["steps"],
    },
  },
  {
    name: "browser_screenshot",
    description: "Capture a screenshot of the current page and return both the file path and inline image. Use som=true to draw numbered @e1/@e2 visual boxes over interactive elements.",
    inputSchema: {
      type: "object",
      properties: {
        fullPage: { type: "boolean", description: "Capture full scrollable page" },
        som: { type: "boolean", description: "Overlay Set-of-Marks @eN labels and register them as clickable refs" },
        format: { type: "string", enum: ["png", "jpeg"], description: "Image format (jpeg is smaller/faster)" },
        quality: { type: "number", description: "JPEG quality 1-100 (default 75)" },
        path: { type: "string", description: "Optional output file path" },
        inlineImage: { type: "boolean", description: "Include base64 image content block (default true)" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_trace",
    description: "Capture a complete failure/debug trace bundle (screenshot + A11y snapshot + diagnostics) to disk.",
    inputSchema: {
      type: "object",
      properties: {
        fullPage: { type: "boolean", description: "Capture full scrollable page in trace screenshot" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_get",
    description: "Read page or element data (title, url, text, html, value, markdown, box).",
    inputSchema: {
      type: "object",
      properties: {
        field: { type: "string", enum: ["title", "url", "text", "html", "value", "markdown", "box"] },
        target: { type: "string", description: "Optional @eN ref or selector" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["field"],
    },
  },
  {
    name: "browser_assert",
    description: "Run a deterministic assertion against page state or content.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["compare", "state"] },
        field: { type: "string" },
        op: { type: "string" },
        value: { type: "string" },
        state: { type: "string", enum: ["visible", "hidden", "checked"] },
        target: { type: "string", description: "Optional @eN ref or selector" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_wait",
    description: "Wait for load state, element selector/@ref, or fixed timeout.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["load", "selector", "timeout"] },
        state: { type: "string", description: "Load state or selector state (visible/hidden/attached/detached)" },
        target: { type: "string", description: "Element @ref or selector for mode='selector'" },
        ms: { type: "number", description: "Duration in ms for mode='timeout'" },
        timeout: { type: "number", description: "Max wait timeout in ms" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["mode"],
    },
  },
  {
    name: "browser_evaluate",
    description: "Evaluate a JavaScript expression in the active page.",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "JavaScript expression to evaluate" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["expression"],
    },
  },
  {
    name: "browser_tabs",
    description: "List, open, switch, or close browser tabs.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "new", "switch", "close"] },
        url: { type: "string", description: "Optional URL for action='new'" },
        targetId: { type: "string", description: "pageId or index for switch/close" },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_act",
    description: "Perform a natural-language action via Stagehand AI (requires model configuration).",
    inputSchema: {
      type: "object",
      properties: {
        instruction: { type: "string", description: "Natural language action instruction" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["instruction"],
    },
  },
  {
    name: "browser_extract",
    description: "Extract structured data from the page via Stagehand AI (requires model configuration).",
    inputSchema: {
      type: "object",
      properties: {
        instruction: { type: "string", description: "Extraction instruction" },
        schema: { type: "object", description: "Optional JSON Schema for structured output" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["instruction"],
    },
  },
  {
    name: "browser_diagnostics",
    description: "Read captured console errors, uncaught page errors, and failed/4xx/5xx network requests on the active tab.",
    inputSchema: {
      type: "object",
      properties: {
        clear: { type: "boolean", description: "Clear buffered diagnostics after reading" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_hover",
    description: "Move the mouse cursor to viewport coordinates (x, y) to reveal hover menus or tooltips.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Viewport X coordinate in CSS pixels" },
        y: { type: "number", description: "Viewport Y coordinate in CSS pixels" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "browser_scroll",
    description: "Scroll the viewport at (x, y) by (deltaX, deltaY) pixels.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Viewport X coordinate (default 400)" },
        y: { type: "number", description: "Viewport Y coordinate (default 400)" },
        deltaX: { type: "number", description: "Horizontal scroll delta (default 0)" },
        deltaY: { type: "number", description: "Vertical scroll delta (positive scrolls down, default 500)" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
    },
  },
  {
    name: "browser_navigate",
    description: "Navigate browser history on the active tab: back, forward, or reload.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["back", "forward", "reload"], description: "Navigation action" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_upload",
    description: "Upload one or more local files to a file input element identified by @eN ref or selector.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "File input @eN ref or selector" },
        files: { type: "array", items: { type: "string" }, description: "Absolute file paths to upload" },
        tab: { type: "string", description: "Optional tab pageId or index" },
      },
      required: ["target", "files"],
    },
  },
  {
    name: "browser_status",
    description: "Inspect current browser session status, active page, and tab count.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_stop",
    description: "Stop the running browser session.",
    inputSchema: { type: "object", properties: {} },
  },
];

function mimeForImagePath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

function withTab(params, tab) {
  if (tab === undefined || tab === null || String(tab).trim() === "") return params;
  return { ...params, targetTab: tab };
}

function mapToolToRpc(name, args = {}) {
  switch (name) {
    case "browser_open": {
      const url = resolveBrowseUrl(String(args.url ?? "")) || String(args.url ?? "").trim();
      if (!url) throw new Error("url 不能为空");
      return { method: "open", params: withTab({ url, waitUntil: args.waitUntil }, args.tab), autoStart: true };
    }
    case "browser_snapshot":
      return {
        method: "snapshot",
        params: withTab({
          interactive: args.interactive === true,
          filter: typeof args.filter === "string" ? args.filter : undefined,
          includeIframes: args.includeIframes === true,
          diff: args.diff === true,
          maxNodes: args.maxNodes,
        }, args.tab),
        autoStart: true,
      };
    case "browser_click":
      return { method: "click", params: withTab({ target: args.target }, args.tab), autoStart: true };
    case "browser_fill":
      return {
        method: "fill",
        params: withTab({ target: args.target, value: String(args.value ?? ""), pressEnter: args.pressEnter === true }, args.tab),
        autoStart: true,
      };
    case "browser_select":
      return { method: "select", params: withTab({ target: args.target, value: String(args.value ?? "") }, args.tab), autoStart: true };
    case "browser_type":
      return { method: "type", params: withTab({ text: String(args.text ?? ""), target: args.target, delay: args.delay }, args.tab), autoStart: true };
    case "browser_press":
      return { method: "press", params: withTab({ key: String(args.key ?? "Enter") }, args.tab), autoStart: true };
    case "browser_batch":
      return {
        method: "batch",
        params: withTab({ steps: args.steps, stopOnFail: args.stopOnFail !== false, traceOnFail: args.traceOnFail === true }, args.tab),
        autoStart: true,
      };
    case "browser_screenshot":
      return {
        method: "screenshot",
        params: withTab({
          fullPage: args.fullPage === true,
          som: args.som === true,
          format: args.format,
          quality: args.quality,
          path: args.path,
        }, args.tab),
        autoStart: true,
      };
    case "browser_trace":
      return {
        method: "trace",
        params: withTab({ fullPage: args.fullPage === true }, args.tab),
        autoStart: true,
      };
    case "browser_get":
      return { method: "get", params: withTab({ field: args.field || "title", target: args.target }, args.tab), autoStart: true };
    case "browser_assert":
      return {
        method: "assert",
        params: withTab({
          kind: args.kind,
          field: args.field,
          op: args.op,
          value: args.value,
          state: args.state,
          target: args.target,
        }, args.tab),
        autoStart: true,
      };
    case "browser_wait": {
      const mode = String(args.mode ?? "load");
      if (mode === "selector") {
        return { method: "waitSelector", params: withTab({ target: args.target, state: args.state, timeout: args.timeout }, args.tab), autoStart: true };
      }
      if (mode === "timeout") {
        return { method: "waitTimeout", params: withTab({ ms: args.ms ?? 1000 }, args.tab), autoStart: true };
      }
      return { method: "waitLoad", params: withTab({ state: args.state || "load", timeout: args.timeout }, args.tab), autoStart: true };
    }
    case "browser_evaluate":
      return { method: "evaluate", params: withTab({ expression: String(args.expression ?? "") }, args.tab), autoStart: true };
    case "browser_tabs": {
      const action = String(args.action ?? "list");
      if (action === "new") return { method: "tabNew", params: { url: args.url }, autoStart: true };
      if (action === "switch") return { method: "tabSwitch", params: { targetId: args.targetId }, autoStart: true };
      if (action === "close") return { method: "tabClose", params: { targetId: args.targetId }, autoStart: true };
      return { method: "tabList", params: {}, autoStart: true };
    }
    case "browser_act":
      return { method: "act", params: withTab({ instruction: String(args.instruction ?? "") }, args.tab), autoStart: true };
    case "browser_extract":
      return { method: "extract", params: withTab({ instruction: String(args.instruction ?? ""), schema: args.schema }, args.tab), autoStart: true };
    case "browser_diagnostics":
      return { method: "diagnostics", params: withTab({ clear: args.clear === true }, args.tab), autoStart: true };
    case "browser_hover":
      return { method: "mouseHover", params: withTab({ x: args.x, y: args.y }, args.tab), autoStart: true };
    case "browser_scroll":
      return {
        method: "mouseScroll",
        params: withTab({
          x: args.x ?? 400,
          y: args.y ?? 400,
          deltaX: args.deltaX ?? 0,
          deltaY: args.deltaY ?? 500,
        }, args.tab),
        autoStart: true,
      };
    case "browser_navigate": {
      const action = String(args.action ?? "reload");
      if (action !== "back" && action !== "forward" && action !== "reload") {
        throw new Error(`不支持的导航动作：${action}`);
      }
      return { method: action, params: withTab({}, args.tab), autoStart: true };
    }
    case "browser_upload":
      return {
        method: "upload",
        params: withTab({ target: args.target, files: Array.isArray(args.files) ? args.files : [] }, args.tab),
        autoStart: true,
      };
    case "browser_status":
      return { method: "status", params: {}, autoStart: false };
    case "browser_stop":
      return { method: "stop", params: {}, autoStart: false };
    default:
      throw new Error(`未知 MCP 工具：${name}`);
  }
}

async function formatToolCallResult(name, args, result, pageMeta) {
  if (name === "browser_snapshot" && result && typeof result === "object" && typeof result.tree === "string") {
    const header = [
      `URL: ${result.url ?? pageMeta?.url ?? ""}`,
      pageMeta?.title ? `Title: ${pageMeta.title}` : "",
      `Refs: ${result.refCount ?? 0}${result.truncated ? " (truncated)" : ""}`,
    ].filter(Boolean).join(" | ");
    return {
      content: [{ type: "text", text: `${header}\n\n${result.tree}` }],
      isError: false,
    };
  }

  if (name === "browser_screenshot" && result && typeof result === "object" && typeof result.path === "string") {
    const content = [
      {
        type: "text",
        text: JSON.stringify({ path: result.path, url: pageMeta?.url ?? null, title: pageMeta?.title ?? null }, null, 2),
      },
    ];
    if (args?.inlineImage !== false) {
      try {
        const bytes = await readFile(result.path);
        // Cap inline base64 at 4 MiB raw bytes to keep context bounded.
        if (bytes.byteLength > 0 && bytes.byteLength <= 4 * 1024 * 1024) {
          content.push({
            type: "image",
            mimeType: mimeForImagePath(result.path),
            data: bytes.toString("base64"),
          });
        }
      } catch {
        // Fallback to path-only if reading screenshot fails.
      }
    }
    return { content, isError: false };
  }

  const isError =
    (name === "browser_assert" && result && typeof result === "object" && result.passed === false)
    || (name === "browser_batch" && result && typeof result === "object" && result.ok === false);

  const payload = pageMeta
    ? { page: pageMeta, result }
    : result;

  return {
    content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }],
    isError,
  };
}

/**
 * Handle a single MCP JSON-RPC 2.0 message. Returns a response object or `null` for notifications.
 * @param {any} msg
 * @param {{ callDaemonSingleTrip: Function }} deps
 */
export async function handleMcpMessage(msg, deps) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const id = msg.id ?? null;
  const method = msg.method;

  if (typeof method !== "string") {
    if (!hasId) return null;
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Missing method" } };
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  try {
    if (method === "initialize") {
      const requested = typeof msg.params?.protocolVersion === "string"
        ? msg.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "tools/call") {
      const toolName = String(msg.params?.name ?? "");
      const toolArgs = msg.params?.arguments && typeof msg.params.arguments === "object"
        ? msg.params.arguments
        : {};
      const mapped = mapToolToRpc(toolName, toolArgs);
      const wantsPageMeta = mapped.method !== "status" && mapped.method !== "stop" && mapped.method !== "ping";
      try {
        const { result, pageMeta } = await deps.callDaemonSingleTrip(mapped.method, mapped.params, {
          autoStart: mapped.autoStart,
          includePageMeta: wantsPageMeta,
        });
        const formatted = await formatToolCallResult(toolName, toolArgs, result, pageMeta);
        return { jsonrpc: "2.0", id, result: formatted };
      } catch (toolError) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(toolError?.message ?? toolError) }],
            isError: true,
          },
        };
      }
    }

    if (!hasId) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (error) {
    if (!hasId) return null;
    return { jsonrpc: "2.0", id, error: { code: -32603, message: String(error?.message ?? error) } };
  }
}

/**
 * Run the stdio MCP server loop.
 * @param {{ callDaemonSingleTrip: Function }} deps
 */
export async function runMcpServer(deps) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (payload) => {
    if (payload) process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  await new Promise((resolve) => {
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${error.message}` } });
        return;
      }
      void handleMcpMessage(parsed, deps).then(write);
    });
    rl.on("close", resolve);
  });
}
