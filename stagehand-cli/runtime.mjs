/** SDK compatibility for deterministic browser operations (no model required). */
export async function closeBrowserSession(session, timeoutMs = 3000) {
  // SDK shutdown can stall after a transport failure. Always close the browser
  // handle too; v4 Stagehand.close() only disposes its RPC/context resources.
  for (const resource of [session?.stagehand, session?.browser]) {
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => resource?.close?.()),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } catch { /* best effort, continue to the owned browser */ }
    finally { clearTimeout(timer); }
  }
}

/** Empty tabs are valid; a failed pages RPC means the session is unusable. */
export async function browserSessionHealth(session, timeoutMs = 2000) {
  if (!session) return { running: false, pages: [], error: null };
  let timer;
  try {
    const pages = await Promise.race([
      browserPages(session),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("浏览器连接检查超时")), timeoutMs); }),
    ]);
    return { running: true, pages, error: null };
  }
  catch (error) { return { running: false, pages: [], error: String(error?.message ?? error) }; }
  finally { clearTimeout(timer); }
}

export function browserContext(session) {
  if (!session) throw new Error("浏览器会话未启动");
  return session.browser?.context ?? session.stagehand?.browser?.context ?? session.stagehand?.context;
}

export async function browserPages(session) {
  const context = browserContext(session);
  const pages = await (typeof context?.pages === "function" ? context.pages() : context?.pages ?? []);
  // Reuse the SDK inventory so external tab closes also release snapshots and listeners.
  session.onPages?.(pages);
  return pages;
}

export const pageKey = (page) => page?.pageId ?? page;

export async function pageUrl(page) {
  return (typeof page?.url === "function" ? await page.url() : page?.url) ?? null;
}

export async function currentPage(session) {
  const pages = await browserPages(session);
  if (!pages.length) throw new Error("当前没有可用页面，请先 tab new 创建标签");
  let page = pages.find((item) => pageKey(item) === session.selectedPage);
  if (!page && session.selectedPage == null) {
    const native = await browserContext(session)?.activePage?.();
    page = pages.find((item) => pageKey(item) === pageKey(native));
  }
  page ??= pages[Math.min(session.pageIndex, pages.length - 1)] ?? pages[0];
  if (!page) throw new Error("当前没有可用页面，请先 tab new 创建标签");
  session.selectedPage = pageKey(page);
  session.pageIndex = pages.findIndex((item) => pageKey(item) === pageKey(page));
  return page;
}

export async function selectPage(session, page) {
  const context = browserContext(session);
  // v4 AI operations use context.activePage(); bringToFront alone doesn't set it.
  if (typeof context?.setActivePage === "function") await context.setActivePage(page);
  else await page.bringToFront?.();
  session.selectedPage = pageKey(page);
  session.pageIndex = (await browserPages(session)).findIndex((item) => pageKey(item) === pageKey(page));
  return { index: session.pageIndex, pageId: page.pageId ?? null };
}

export async function switchPage(session, target) {
  const pages = await browserPages(session);
  const index = target == null || String(target).trim() === "" ? NaN : Number(target);
  const page = Number.isInteger(index) ? pages[index] : pages.find((item) => item.pageId === target);
  if (!page) throw new Error("无效的标签索引或 pageId，请先 tab list");
  return selectPage(session, page);
}

/** Call from the RPC serial executor so tab selection and action stay atomic. */
export async function executeOnTab(session, target, operation) {
  if (target !== undefined) {
    if ((typeof target !== "string" && typeof target !== "number") || String(target).trim() === "") {
      throw new Error("无效的标签目标，请指定 pageId 或标签索引");
    }
    await switchPage(session, target);
  }
  return operation();
}

export const TAB_TARGET_METHODS = new Set([
  "open", "reload", "back", "forward", "act", "observe", "extract", "agent",
  "snapshot", "screenshot", "click", "fill", "select", "type", "press", "upload",
  "highlight", "get", "is", "evaluate", "runCode", "viewport", "assert", "expect",
  "mouseClick", "mouseHover", "mouseScroll", "mouseDrag", "waitLoad", "waitSelector",
  "waitTimeout", "clipboardRead", "clipboardWrite", "webmcpTools", "webmcpInvoke",
  "batch", "diagnostics", "trace",
]);

export async function closePage(session, target) {
  const selected = await currentPage(session);
  const pages = await browserPages(session);
  const index = target == null || target === "" ? session.pageIndex : Number(target);
  const page = Number.isInteger(index) ? pages[index] : pages.find((item) => item.pageId === target);
  if (!page) throw new Error("找不到要关闭的标签，请先 tab list");
  const closed = pages.findIndex((item) => pageKey(item) === pageKey(page));
  await page.close();
  const remaining = await browserPages(session);
  const next = remaining.find((item) => pageKey(item) === pageKey(selected))
    ?? remaining[Math.min(closed, remaining.length - 1)];
  if (next) await selectPage(session, next);
  else { session.selectedPage = null; session.pageIndex = 0; }
  return { closed, pageId: page.pageId ?? null };
}

export function finiteNumber(value, name, { min = -Infinity, integer = false } = {}) {
  const number = value == null || value === "" ? NaN : Number(value);
  if (!Number.isFinite(number) || number < min || (integer && !Number.isInteger(number))) {
    throw new Error(`${name} 需要${integer ? "整数" : "有限数值"}${Number.isFinite(min) ? `，且不小于 ${min}` : ""}`);
  }
  return number;
}

export function normalizeCdpUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error("CDP 模式需要调试地址，例如 9222 或 http://127.0.0.1:9222");
  const port = /^\d+$/.test(text) ? Number(text) : null;
  if (port != null) {
    if (port < 1 || port > 65535) throw new Error("CDP 端口必须在 1–65535 之间");
    return `http://127.0.0.1:${port}`;
  }
  let url;
  try { url = new URL(text); } catch { throw new Error("CDP 地址需要 http(s) 或 ws(s) URL，或端口号"); }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error("不支持的 CDP 地址协议");
  return text;
}

export async function pointerAction(page, method, params) {
  if (method === "mouseScroll") {
    const dx = finiteNumber(params.dx, "dx");
    const dy = finiteNumber(params.dy, "dy");
    if (page.mouse?.wheel) return page.mouse.wheel(dx, dy);
    // v4 scroll requires a viewport origin in addition to deltas.
    return page.scroll(finiteNumber(params.x ?? 0, "x"), finiteNumber(params.y ?? 0, "y"), dx, dy);
  }
  if (method === "mouseDrag") {
    const coords = ["x1", "y1", "x2", "y2"].map((key) => finiteNumber(params[key], key, { min: 0 }));
    if (typeof page.dragAndDrop === "function") await page.dragAndDrop(...coords);
    else {
      if (!page.mouse) throw new Error("当前 page 不支持拖动");
      await page.mouse.move(coords[0], coords[1]);
      await page.mouse.down();
      try { await page.mouse.move(coords[2], coords[3]); }
      finally { await page.mouse.up(); }
    }
    return { dragged: true };
  }
  const x = finiteNumber(params.x, "x", { min: 0 });
  const y = finiteNumber(params.y, "y", { min: 0 });
  if (method === "mouseHover") return page.mouse ? page.mouse.move(x, y) : page.hover(x, y);
  if (params.button && !["left", "right", "middle"].includes(params.button)) throw new Error("button 仅支持 left / right / middle");
  return (page.mouse ?? page).click(x, y, params.button ? { button: params.button } : undefined);
}

export async function setViewport(page, kind, params) {
  const width = finiteNumber(params.width, "width", { min: 1, integer: true });
  const height = finiteNumber(params.height, "height", { min: 1, integer: true });
  if (typeof page.setViewportSize !== "function") return page.viewport({ width, height });
  return kind === "v4" ? page.setViewportSize(width, height) : page.setViewportSize({ width, height });
}

/** Shared by stdin and daemon clients so start/stop/tab/actions cannot interleave. */
export function createSerialExecutor() {
  let pending = Promise.resolve();
  return (operation) => {
    const result = pending.then(operation);
    pending = result.then(() => {}, () => {});
    return result;
  };
}

/**
 * Per-tab concurrency scheduler: commands targeting distinct explicit tabs can
 * overlap while same-tab commands remain strictly FIFO and global session
 * operations acquire an exclusive barrier across all lanes.
 */
export function createTabScheduler() {
  const lanes = new Map();
  let globalBarrier = Promise.resolve();

  return (laneKey, operation, { exclusive = false } = {}) => {
    if (exclusive || laneKey == null) {
      const allPending = Promise.allSettled([globalBarrier, ...lanes.values()]);
      const run = allPending.then(operation);
      globalBarrier = run.then(() => {}, () => {});
      // New lanes already wait on this barrier, which includes every previous lane.
      lanes.clear();
      return run;
    }
    const key = String(laneKey);
    const prev = lanes.get(key) ?? Promise.resolve();
    const run = Promise.allSettled([globalBarrier, prev]).then(operation);
    const settled = run.then(() => {}, () => {});
    lanes.set(key, settled);
    settled.finally(() => {
      if (lanes.get(key) === settled) lanes.delete(key);
    });
    return run;
  };
}
