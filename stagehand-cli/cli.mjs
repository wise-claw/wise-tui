#!/usr/bin/env node
/**
 * Wise Stagehand CLI + sidecar.
 * - No argv: JSON-lines RPC over stdin/stdout (Tauri sidecar).
 * - `wise browse <cmd>` / `wise-browse <cmd>`: one-shot CLI via local daemon.
 * - `--daemon`: unix-socket JSON-lines server sharing one browser session.
 */
import { createInterface } from "node:readline";
import { mkdir, readFile, writeFile, unlink, readdir, rm, readlink, open, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { prepareRuntime, registerRuntimeHolder } from "./updater.mjs";
import { requestSocket, acquireProcessLock, isProcessAlive } from "./ipc.mjs";
import { browserContext, browserPages, currentPage, selectPage, switchPage, closePage, pageKey, pageUrl, normalizeCdpUrl, pointerAction, setViewport, finiteNumber, createSerialExecutor, executeOnTab, TAB_TARGET_METHODS, closeBrowserSession, browserSessionHealth } from "./runtime.mjs";
import { parseWiseBrowseArgv, WISE_BROWSE_HELP, formatCliOutput, resolveBrowseUrl } from "./argv.mjs";
import { buildRefSnapshot, collectDomFallbackSnapshot, computeSnapshotDiff, createRefRegistry, normalizeXPathSelector, parseRefToken } from "./refs.mjs";
import { createDiagnosticsStore } from "./diagnostics.mjs";
import { validateNavigationUrl } from "./security.mjs";
import { DOM_TO_MARKDOWN_FN, SOM_INJECT_FN, SOM_CLEANUP_SCRIPT, normalizeMarkdown } from "./content.mjs";
import {
  evaluateCompare,
  evaluateState,
  interpretExpectPayload,
  parseSuiteDocument,
  buildSuiteReport,
  isAssertionFailure,
  formatMarkdownReport,
  summarizeLatestPointer,
  DEFAULT_ACCEPT_SUITE,
} from "./assert.mjs";
import {
  sanitizeAuthProfileName,
  looksLoggedIn,
  summarizeAuthState,
} from "./auth.mjs";

/** @type {null | { kind: "v3" | "v4"; stagehand: any; browser?: any; pageIndex: number; model?: string }} */
let session = null;
const refRegistry = createRefRegistry();
const diagnostics = createDiagnosticsStore();

function reconcilePages(pages) {
  // Ignore a late health check from a previous session.
  if (this !== session) return;
  const live = new Set(pages.map(pageKey));
  refRegistry.retainPages(live);
  diagnostics.retainPages(live);
  if (!live.has(session.selectedPage)) session.selectedPage = undefined;
}
const DIAG_ACTION_METHODS = new Set([
  "open", "reload", "back", "forward", "click", "fill", "select", "type", "press", "batch", "act",
]);
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_NAV_WAIT_UNTIL = "domcontentloaded";
const SESSION_HEALTH_TTL_MS = 3000;

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function callFirst(target, names, args = []) {
  if (!target) throw new Error("目标对象不存在");
  for (const name of names) {
    const fn = target[name];
    if (typeof fn === "function") return await fn.apply(target, args);
  }
  throw new Error(`不支持方法 ${names.join("/")}`);
}

let runtimePrepared = false;
async function importStagehand() {
  if (!runtimePrepared) {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    // Only update the writable user installation, never repository or bundled resources.
    if (existsSync(path.join(dir, ".wise-managed"))) {
      const config = await loadCliConfig();
      // Register holder immediately without blocking the first command on network updates.
      const { updateDue } = await registerRuntimeHolder(dir, { enabled: config.autoUpdate !== false }).catch(() => ({ updateDue: false }));
      if (updateDue) {
        try {
          const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "update", "--background"], {
            detached: true,
            stdio: "ignore",
            cwd: dir,
          });
          child.unref();
        } catch {
          // background update is best-effort
        }
      }
    }
    runtimePrepared = true;
  }
  return import("@browserbasehq/stagehand");
}

async function importZod() {
  try {
    return await import("zod/v4");
  } catch {
    return import("zod");
  }
}

async function activePage() {
  return currentPage(session);
}

async function listPages() {
  return browserPages(session);
}

async function resolveTargetSelector(page, target) {
  if (!target) throw new Error("缺少目标选择器或元素引用（如 @e1）");
  const raw = String(target);
  if (!parseRefToken(raw)) return raw;
  const url = await pageUrl(page).catch(() => null);
  return refRegistry.resolve(pageKey(page), raw, url).selector;
}

async function resolveLocator(page, target) {
  const selector = await resolveTargetSelector(page, target);
  if (typeof page.locator === "function") return page.locator(selector);
  throw new Error("当前 Stagehand page 不支持 locator");
}

async function startSession(params = {}) {
  if (session) {
    const health = await browserSessionHealth(session);
    if (health.running) {
      if (!health.pages.length) await selectPage(session, await browserContext(session).newPage());
      return { alreadyRunning: true, kind: session.kind };
    }
    await stopSession();
  }
  const mod = await importStagehand();
  const env = String(params.env ?? "local").toLowerCase();
  if (!["local", "browserbase", "remote", "cdp"].includes(env)) throw new Error(`不支持的运行环境：${env}`);
  const cdpUrl = env === "cdp" ? normalizeCdpUrl(params.cdpUrl) : undefined;
  const headed = params.headed !== false;
  const persistAuth = params.persistAuth !== false && env !== "cdp";
  const authProfile = sanitizeAuthProfileName(params.authProfile || "default");
  const model = params.model ? String(params.model) : undefined;
  const apiKey = params.browserbaseApiKey || process.env.BROWSERBASE_API_KEY;
  const modelApiKey = params.modelApiKey || process.env.STAGEHAND_MODEL_API_KEY;
  let userDataDir = params.userDataDir ? String(params.userDataDir) : "";
  if (persistAuth && env === "local" && !userDataDir) {
    userDataDir = authProfileDir(authProfile);
    await mkdir(userDataDir, { recursive: true });
  }
  let releaseProfile;
  let browser;
  let stagehand;
  try {
    if (env === "local" && userDataDir) {
      userDataDir = path.resolve(userDataDir);
      releaseProfile = await acquireProcessLock(`${userDataDir}.wise-lock`);
      // Also detect browsers launched by older Wise versions, which have no lock.
      const singleton = await readlink(path.join(userDataDir, "SingletonLock")).catch((error) => {
        if (["ENOENT", "EINVAL"].includes(error.code)) return "";
        throw error;
      });
      const match = singleton.match(/^(.*)-(\d+)$/);
      if (match && (match[1] !== os.hostname() || isProcessAlive(Number(match[2])))) {
        throw new Error(`登录档案 ${authProfile} 已被 Chrome 占用，请先停止对应的自动化浏览器，或选择其他登录档案 / CDP 模式`);
      }
    }
    if (typeof mod.Stagehand?.create === "function") {
      if (env === "browserbase" || env === "remote") {
        if (!apiKey) throw new Error("Browserbase 模式需要 BROWSERBASE_API_KEY");
        if (!mod.browserbase?.launch) throw new Error("当前 SDK 不支持 browserbase.launch");
        browser = await mod.browserbase.launch({
          apiKey,
          projectId: params.browserbaseProjectId || process.env.BROWSERBASE_PROJECT_ID,
        });
      } else if (env === "cdp") {
        if (mod.localBrowser?.connect) {
          browser = await mod.localBrowser.connect({ cdpUrl });
        } else if (mod.localBrowser?.launch) {
          browser = await mod.localBrowser.launch({ cdpUrl });
        } else {
          throw new Error("当前 SDK 不支持 CDP 附着");
        }
      } else {
        if (!mod.localBrowser?.launch) throw new Error("当前 SDK 不支持 localBrowser.launch");
        const launchOpts = { headless: !headed };
        if (userDataDir) launchOpts.userDataDir = userDataDir;
        browser = await mod.localBrowser.launch(launchOpts);
      }
      const createOpts = {
        browser,
        selfHeal: params.selfHeal !== false,
      };
      if (model) {
        createOpts.model = modelApiKey ? { modelName: model, apiKey: modelApiKey } : model;
        if (params.cache !== false) createOpts.cache = params.cache ?? true;
      }
      if (params.domSettleTimeoutMs != null) {
        createOpts.domSettleTimeoutMs = finiteNumber(params.domSettleTimeoutMs, "domSettleTimeoutMs", { min: 0 });
      }
      stagehand = await mod.Stagehand.create(createOpts);
      session = { onPages: reconcilePages, kind: "v4", stagehand, browser, pageIndex: 0, model, env, persistAuth, authProfile, userDataDir, releaseProfile, lastHealthyAt: Date.now() };
      await diagnostics.installOnContext(browserContext(session)).catch(() => {});
      if (!(await listPages()).length) await selectPage(session, await browserContext(session).newPage());
      await hydrateAuthIfNeeded(env, authProfile);
      return { kind: "v4", env, persistAuth, authProfile, userDataDir: userDataDir || null };
    }

    const Stagehand = mod.Stagehand;
    if (typeof Stagehand !== "function") {
      throw new Error("无法加载 Stagehand SDK");
    }
    const ctor = {
      env: env === "browserbase" || env === "remote" ? "BROWSERBASE" : "LOCAL",
      verbose: 0,
      disablePino: true,
    };
    if (apiKey) ctor.apiKey = apiKey;
    if (model) ctor.model = model;
    if (modelApiKey) ctor.modelClientOptions = { apiKey: modelApiKey };
    if (env !== "browserbase" && env !== "remote") {
      ctor.localBrowserLaunchOptions = {
        headless: !headed,
      };
      if (userDataDir) ctor.localBrowserLaunchOptions.userDataDir = userDataDir;
      if (cdpUrl) ctor.localBrowserLaunchOptions.cdpUrl = cdpUrl;
    }
    stagehand = new Stagehand(ctor);
    await stagehand.init();
    session = { onPages: reconcilePages, kind: "v3", stagehand, pageIndex: 0, model, env, persistAuth, authProfile, userDataDir, releaseProfile, lastHealthyAt: Date.now() };
    await diagnostics.installOnContext(browserContext(session)).catch(() => {});
    await hydrateAuthIfNeeded(env, authProfile);
    return { kind: "v3", env: ctor.env, persistAuth, authProfile, userDataDir: userDataDir || null };
  } catch (error) {
    session = null;
    refRegistry.clear();
    diagnostics.clear();
    await closeBrowserSession({ stagehand, browser });
    await releaseProfile?.();
    throw new Error(`浏览器启动失败：${error?.message ?? error}`, { cause: error });
  }
}

async function stopSession() {
  const current = session;
  session = null;
  refRegistry.clear();
  diagnostics.clear();
  if (!current) return { stopped: false };
  await closeBrowserSession(current);
  await current.releaseProfile?.();
  return { stopped: true };
}

async function screenshot(params = {}) {
  const page = await activePage();
  const dir = process.env.STAGEHAND_SCREENSHOT_DIR || path.join(process.cwd(), "screenshots");
  await mkdir(dir, { recursive: true });
  const isJpeg = params.format === "jpeg" || params.format === "jpg";
  const ext = isJpeg ? "jpg" : "png";
  const filePath = params.path
    ? String(params.path)
    : path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`);
  await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  const options = {
    path: filePath,
    fullPage: Boolean(params.fullPage),
    ...(isJpeg ? { type: "jpeg", quality: Number.isFinite(Number(params.quality)) ? Math.min(100, Math.max(10, Number(params.quality))) : 75 } : {}),
  };
  let marks = null;
  if (params.som && typeof page.evaluate === "function") {
    try {
      const rawMarks = await page.evaluate(`(${SOM_INJECT_FN})(${JSON.stringify({ maxMarks: params.maxMarks })})`);
      if (Array.isArray(rawMarks) && rawMarks.length > 0) {
        const refs = {};
        for (const m of rawMarks) {
          if (!m?.ref || !m?.xpath) continue;
          refs[m.ref] = {
            ref: m.ref,
            selector: normalizeXPathSelector(m.xpath),
            role: m.role || "",
            name: m.name || "",
            encodedId: `som-${m.ref}`,
          };
        }
        const url = await pageUrl(page).catch(() => null);
        refRegistry.set(pageKey(page), url, refs);
        marks = rawMarks.map(({ ref, role, name, box }) => ({ ref, role, name, box }));
      }
    } catch {
      // best-effort SoM overlay
    }
  }
  let result;
  try {
    result = await callFirst(page, ["screenshot", "takeScreenshot"], [options]);
  } finally {
    if (params.som && typeof page.evaluate === "function") {
      await page.evaluate(SOM_CLEANUP_SCRIPT).catch(() => {});
    }
  }
  return {
    path: filePath,
    ...(isJpeg ? { format: "jpeg" } : {}),
    ...(marks ? { som: true, refCount: marks.length, marks } : {}),
    result: ArrayBuffer.isView(result) ? { byteLength: result.byteLength } : result ?? null,
  };
}

async function extractData(params) {
  if (!session) throw new Error("浏览器会话未启动");
  const instruction = String(params.instruction ?? "").trim();
  if (!instruction) throw new Error("extract 指令不能为空");
  const zmod = await importZod();
  const z = zmod.z ?? zmod.default ?? zmod;
  let schema;
  if (params.schema && typeof z.fromJSONSchema === "function") {
    schema = z.fromJSONSchema(params.schema);
  } else if (params.schema && z.object) {
    schema = z.any();
  }
  const options = session.kind === "v4" ? { page: await activePage() } : undefined;
  if (schema) return await session.stagehand.extract(instruction, schema, options);
  return await session.stagehand.extract(instruction, options);
}

function finalizeSnapshotResponse(key, url, built, wantDiff) {
  const prevTree = wantDiff ? refRegistry.getLastTree(key, url) : null;
  refRegistry.set(key, url, built.refs, built.tree);
  if (wantDiff && prevTree != null) {
    const delta = computeSnapshotDiff(prevTree, built.tree);
    return {
      tree: delta.diffTree,
      diff: true,
      unchanged: delta.unchanged,
      addedCount: delta.addedCount,
      removedCount: delta.removedCount,
      refCount: built.refCount,
      truncated: built.truncated,
      url,
    };
  }
  return {
    tree: built.tree,
    refCount: built.refCount,
    truncated: built.truncated,
    url,
  };
}

async function snapshot(params = {}) {
  const page = await activePage();
  const key = pageKey(page);
  const url = await pageUrl(page).catch(() => null);
  const wantDiff = params.diff === true;
  const refOpts = {
    interactive: params.interactive === true,
    filter: typeof params.filter === "string" ? params.filter : undefined,
    maxNodes: params.maxNodes,
  };
  if (typeof page.snapshot === "function") {
    const raw = await page.snapshot(
      params.includeIframes ? { includeIframes: true } : undefined,
    );
    if (raw && typeof raw === "object" && typeof raw.formattedTree === "string") {
      const built = buildRefSnapshot(raw, refOpts);
      return finalizeSnapshotResponse(key, url, built, wantDiff);
    }
    return raw;
  }
  if (typeof page.evaluate === "function") {
    const built = await collectDomFallbackSnapshot(page, refOpts);
    return finalizeSnapshotResponse(key, url, built, wantDiff);
  }
  if (session?.stagehand?.observe) {
    return await session.stagehand.observe(
      params.filter ? `find actionable elements matching ${params.filter}` : "find all actionable elements",
    );
  }
  const html = await callFirst(page, ["content", "html"], []);
  return { html: typeof html === "string" ? html.slice(0, 80_000) : html };
}

async function getField(params) {
  const page = await activePage();
  const field = String(params.field ?? "title");
  const target = params.target ? String(params.target) : "";
  if (field === "url") {
    return { value: await pageUrl(page) };
  }
  if (field === "title") {
    return { value: await callFirst(page, ["title"], []) };
  }
  if (target && field !== "markdown") {
    const loc = await resolveLocator(page, target);
    if (field === "text") return { value: await callFirst(loc, ["innerText", "textContent", "text"], []) };
    if (field === "html") return { value: await callFirst(loc, ["innerHTML", "html"], []) };
    if (field === "value") return { value: await callFirst(loc, ["inputValue", "value"], []) };
    if (field === "box") return { value: await callFirst(loc, ["boundingBox", "box"], []) };
  }
  if (field === "html") return { value: await callFirst(page, ["content"], []) };
  if (field === "text") {
    return {
      value: await page.evaluate?.(() => document.body?.innerText ?? "").catch(() => null),
    };
  }
  if (field === "markdown") {
    const selector = target ? await resolveTargetSelector(page, target) : "";
    const raw = await page.evaluate?.(`(${DOM_TO_MARKDOWN_FN})(${JSON.stringify({ selector })})`).catch(() => null);
    if (typeof raw === "string" && raw.trim()) {
      return { value: normalizeMarkdown(raw) };
    }
    const fallback = await page.evaluate?.(() => document.body?.innerText ?? "").catch(() => "");
    return { value: normalizeMarkdown(fallback) };
  }
  throw new Error(`不支持的 get 字段：${field}`);
}

async function runAssert(params = {}) {
  const spec = params.spec && typeof params.spec === "object" ? params.spec : params;
  const kind = spec.kind || (spec.state && spec.target && !spec.field ? "state" : "compare");
  if (kind === "state") {
    const state = String(spec.state ?? "visible");
    const probeState = state === "checked" ? "checked" : "visible";
    const result = await dispatch("is", { state: probeState, target: spec.target });
    const actual = Boolean(result?.value);
    return { ...evaluateState({ state, actual }), spec: { kind: "state", state, target: spec.target } };
  }
  const field = String(spec.field ?? "text");
  const got = await getField({ field, target: spec.target });
  return {
    ...evaluateCompare(got?.value, spec.op || "contains", spec.value),
    spec: { kind: "compare", field, op: spec.op || "contains", value: spec.value, target: spec.target },
    field,
  };
}

async function runExpect(params = {}) {
  const instruction = String(params.instruction ?? "").trim();
  if (!instruction) throw new Error("expect 指令不能为空");
  const extracted = await extractData({
    instruction: `判断当前页面是否满足以下验收条件，只根据页面可见内容回答：${instruction}`,
    schema: {
      type: "object",
      properties: {
        passed: { type: "boolean", description: "是否满足条件" },
        reason: { type: "string", description: "判断理由" },
      },
      required: ["passed", "reason"],
    },
  });
  const judged = interpretExpectPayload(extracted);
  return {
    passed: judged.passed,
    reason: judged.reason,
    message: judged.passed ? `通过：${instruction}` : `失败：${instruction}${judged.reason ? `。${judged.reason}` : ""}`,
    instruction,
    actual: judged.actual,
  };
}

async function dispatch(method, params = {}) {
  switch (method) {
    case "ping":
      return { pong: true, hasSession: (await browserSessionHealth(session)).running };
    case "start":
      return await startSession(params);
    case "stop":
      return await stopSession();
    case "status": {
      const health = await browserSessionHealth(session);
      if (session) session.lastHealthyAt = health.running ? Date.now() : 0;
      const pages = health.pages;
      const page = health.running && pages.length ? await activePage().catch(() => null) : null;
      const [url, title, auth] = await Promise.all([
        page ? pageUrl(page).catch(() => null) : Promise.resolve(null),
        page ? callFirst(page, ["title"], []).catch(() => null) : Promise.resolve(null),
        collectAuthStatus(session?.authProfile, health.running).catch(() => null),
      ]);
      return {
        running: health.running,
        ...(health.error ? { error: `浏览器连接已失效，下次打开时会重新连接：${health.error}` } : {}),
        kind: session?.kind ?? null,
        model: session?.model ?? null,
        pageCount: pages.length,
        pageIndex: page ? session.pageIndex : null,
        pageId: page?.pageId ?? null,
        url,
        title,
        auth,
      };
    }
    case "metrics":
      if (!session) throw new Error("浏览器会话未启动");
      if (typeof session.stagehand.metrics === "function") return await session.stagehand.metrics();
      return session.stagehand.metrics ?? null;
    case "act":
      if (!session) throw new Error("浏览器会话未启动");
      return await session.stagehand.act(params.action ?? String(params.instruction ?? ""), session.kind === "v4" ? { page: await activePage() } : undefined);
    case "extract":
      return await extractData(params);
    case "observe":
      if (!session) throw new Error("浏览器会话未启动");
      return await session.stagehand.observe(String(params.instruction ?? ""), session.kind === "v4" ? { page: await activePage() } : undefined);
    case "agent": {
      if (!session) throw new Error("浏览器会话未启动");
      if (typeof session.stagehand.agent !== "function") {
        throw new Error("当前 Stagehand 版本不含 agent()，请改用 Act / Observe 组合多步任务");
      }
      const agent = session.stagehand.agent({
        model: session.model,
      });
      return await agent.execute({
        instruction: String(params.instruction ?? ""),
        maxSteps: Number(params.maxSteps ?? 20),
      });
    }
    case "open": {
      const rawUrl = String(params.url ?? "").trim();
      if (!rawUrl) throw new Error("url 不能为空");
      const policy = await loadCliConfig();
      const url = validateNavigationUrl(rawUrl, policy);
      let page;
      const pages = await listPages();
      if (!pages.length) {
        page = await browserContext(session).newPage();
        await selectPage(session, page);
      } else {
        page = await activePage();
      }
      const key = pageKey(page);
      refRegistry.invalidate(key);
      diagnostics.markNavigated(key);
      const waitUntil = params.waitUntil || DEFAULT_NAV_WAIT_UNTIL;
      return await callFirst(page, ["goto", "open"], [url, { waitUntil }]);
    }
    case "reload": {
      const page = await activePage();
      const key = pageKey(page);
      refRegistry.invalidate(key);
      diagnostics.markNavigated(key);
      const waitUntil = params.waitUntil || DEFAULT_NAV_WAIT_UNTIL;
      return await callFirst(page, ["reload"], [{ waitUntil }]);
    }
    case "back": {
      const page = await activePage();
      const key = pageKey(page);
      refRegistry.invalidate(key);
      diagnostics.markNavigated(key);
      return await callFirst(page, ["goBack", "back"], []);
    }
    case "forward": {
      const page = await activePage();
      const key = pageKey(page);
      refRegistry.invalidate(key);
      diagnostics.markNavigated(key);
      return await callFirst(page, ["goForward", "forward"], []);
    }
    case "click":
      return await callFirst(await resolveLocator(await activePage(), params.target), ["click"], []);
    case "fill": {
      const page = await activePage();
      const loc = await resolveLocator(page, params.target);
      const result = await callFirst(loc, ["fill"], [String(params.value ?? "")]);
      if (params.pressEnter) {
        await callFirst(page, ["keyPress", "keyboardPress", "press"], ["Enter"]).catch(async () => {
          await loc.press?.("Enter");
        });
      }
      return result;
    }
    case "select":
      return await callFirst(await resolveLocator(await activePage(), params.target), ["selectOption", "select"], [String(params.value ?? "")]);
    case "type": {
      const page = await activePage();
      if (params.target) {
        return await callFirst(await resolveLocator(page, params.target), ["type"], [String(params.text ?? ""), params.delay ? { delay: params.delay } : undefined]);
      }
      return await callFirst(page, ["type", "keyboardType"], [String(params.text ?? "")]);
    }
    case "press":
      return await callFirst(await activePage(), ["keyPress", "press", "keyboardPress"], [String(params.key ?? "Enter")]);
    case "upload":
      return await callFirst(await resolveLocator(await activePage(), params.target), ["setInputFiles", "upload"], [String(params.file ?? "")]);
    case "highlight": {
      const loc = await resolveLocator(await activePage(), params.target);
      if (typeof loc.highlight === "function") return await loc.highlight(params);
      await loc.evaluate?.((el) => {
        el.style.outline = "3px solid #ff4d4f";
      });
      return { highlighted: true };
    }
    case "mouseClick":
    case "mouseHover":
    case "mouseScroll":
    case "mouseDrag":
      return await pointerAction(await activePage(), method, params);
    case "get":
      return await getField(params);
    case "is": {
      const loc = await resolveLocator(await activePage(), params.target);
      if (params.state === "checked") return { value: await callFirst(loc, ["isChecked"], []) };
      return { value: await callFirst(loc, ["isVisible", "visible"], []) };
    }
    case "assert":
      return await runAssert(params);
    case "expect":
      return await runExpect(params);
    case "batch":
      return await runBatch(params);
    case "evaluate": {
      const page = await activePage();
      const expression = String(params.expression ?? "");
      return await page.evaluate(expression);
    }
    case "runCode": {
      const page = await activePage();
      const context = browserContext(session);
      const browser = session?.browser ?? session?.stagehand;
      const stagehand = session?.stagehand;
      const fn = new Function("page", "context", "browser", "stagehand", `return (async () => { ${String(params.code ?? "")} })();`);
      return await fn(page, context, browser, stagehand);
    }
    case "viewport":
      return await setViewport(await activePage(), session.kind, params);
    case "screenshot":
      return await screenshot(params);
    case "snapshot":
      return await snapshot(params);
    case "diagnostics": {
      const page = await activePage();
      const key = pageKey(page);
      await diagnostics.ensurePage(page, key, { force: true });
      await diagnostics.drainPage(page, key);
      return diagnostics.getSummary(key, { clear: Boolean(params.clear) });
    }
    case "trace":
      return await collectTrace(params);
    case "waitLoad": {
      const page = await activePage();
      const state = params.state || "load";
      if (typeof page.waitForLoadState !== "function") throw new Error("当前 page 不支持等待加载状态");
      const timeout = params.timeout == null ? undefined : finiteNumber(params.timeout, "timeout", { min: 0 });
      return await page.waitForLoadState(state, session.kind === "v4" ? timeout : { timeout });
    }
    case "waitSelector": {
      const page = await activePage();
      const selector = await resolveTargetSelector(page, params.target);
      return await callFirst(page, ["waitForSelector"], [selector, { state: params.state || "visible", timeout: params.timeout }]);
    }
    case "waitTimeout": {
      const ms = finiteNumber(params.ms ?? 1000, "ms", { min: 0 });
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { waited: ms };
    }
    case "tabList": {
      const pages = await listPages();
      const selected = pages.length ? await activePage() : null;
      return await Promise.all(pages.map(async (p, i) => {
        const [url, title] = await Promise.all([
          pageUrl(p).catch(() => null),
          callFirst(p, ["title"], []).catch(() => null),
        ]);
        return {
          index: i,
          pageId: p.pageId ?? null,
          active: p.pageId != null ? p.pageId === selected?.pageId : p === selected,
          url,
          title,
        };
      }));
    }
    case "tabNew": {
      let validatedUrl = null;
      if (params.url) {
        const policy = await loadCliConfig();
        validatedUrl = validateNavigationUrl(String(params.url), policy);
      }
      const context = browserContext(session);
      const page = await callFirst(context, ["newPage"], []);
      const selection = await selectPage(session, page);
      if (validatedUrl) {
        const waitUntil = params.waitUntil || DEFAULT_NAV_WAIT_UNTIL;
        await callFirst(page, ["goto"], [validatedUrl, { waitUntil }]);
      }
      return selection;
    }
    case "tabSwitch":
      return await switchPage(session, params.targetId);
    case "tabClose": {
      const closed = await closePage(session, params.targetId);
      if (closed?.pageId != null) {
        refRegistry.invalidate(closed.pageId);
        diagnostics.invalidate(closed.pageId);
      }
      return closed;
    }
    case "clipboardRead": {
      const context = browserContext(session);
      if (context?.clipboard?.read) return await context.clipboard.read();
      const page = await activePage();
      return await page.evaluate?.(() => navigator.clipboard.readText());
    }
    case "clipboardWrite": {
      const context = browserContext(session);
      const text = String(params.text ?? "");
      if (context?.clipboard?.write) return await context.clipboard.write(text);
      const page = await activePage();
      return await page.evaluate?.((value) => navigator.clipboard.writeText(value), text);
    }
    case "webmcpTools": {
      const page = await activePage();
      if (typeof page.tools !== "function") throw new Error("当前 Stagehand 版本不含 WebMCP page.tools()");
      const tools = await page.tools({ timeout: Number(params.timeout ?? 1000) });
      return (tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        frameId: tool.frameId,
      }));
    }
    case "webmcpInvoke": {
      const page = await activePage();
      if (typeof page.tools !== "function") throw new Error("当前 Stagehand 版本不含 WebMCP");
      const tools = await page.tools({ timeout: 3000 });
      const tool = (tools ?? []).find((item) => item.name === params.name);
      if (!tool) throw new Error(`未找到 WebMCP 工具 ${params.name}`);
      const invocation = await tool.invoke({ input: params.input ?? {} });
      return await invocation.result({ timeout: Number(params.timeout ?? 30_000) });
    }
    case "authStatus":
      return await collectAuthStatus(params.profile);
    case "authSave":
      return await saveAuthSnapshot(params.profile);
    case "authLoad":
      return await loadAuthSnapshot(params.profile);
    case "authWait":
      return await waitForLogin(params);
    case "authClear":
      return await clearAuthSnapshot(params.profile, params.purge === true);
    case "authList":
      return await listAuthSnapshots();
    case "authCookies": {
      const cookies = await readCookies();
      return {
        count: cookies.length,
        cookies: cookies.map((item) => ({
          name: item.name,
          domain: item.domain,
          path: item.path,
          httpOnly: item.httpOnly,
          secure: item.secure,
        })),
      };
    }
    default:
      throw new Error(`未知方法：${method}`);
  }
}

function normalizeBatchStep(rawStep, index) {
  if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
    throw new Error(`batch 第 ${index + 1} 步必须是对象`);
  }
  if (typeof rawStep.action === "string" && rawStep.action.trim()) {
    const { action, ...rest } = rawStep;
    const key = action.trim();
    if (key === "wait") {
      if (rest.target || rest.selector) return { method: "waitSelector", params: { target: rest.target || rest.selector, state: rest.state, timeout: rest.timeout ?? rest.ms } };
      if (rest.state && !rest.ms) return { method: "waitLoad", params: { state: rest.state, timeout: rest.timeout } };
      return { method: "waitTimeout", params: { ms: rest.ms ?? 1000 } };
    }
    if (key === "fill") return { method: "fill", params: { ...rest, pressEnter: Boolean(rest.pressEnter ?? rest.enter) } };
    return { method: key, params: rest };
  }
  if (rawStep.open != null) return { method: "open", params: { url: resolveBrowseUrl(String(rawStep.open)) || String(rawStep.open), waitUntil: rawStep.waitUntil } };
  if (rawStep.click != null) return { method: "click", params: { target: String(rawStep.click) } };
  if (rawStep.fill != null) return { method: "fill", params: { target: String(rawStep.fill), value: String(rawStep.value ?? ""), pressEnter: Boolean(rawStep.pressEnter ?? rawStep.enter) } };
  if (rawStep.select != null) return { method: "select", params: { target: String(rawStep.select), value: String(rawStep.value ?? "") } };
  if (rawStep.type != null) return { method: "type", params: { text: String(rawStep.type), target: rawStep.target ? String(rawStep.target) : undefined, delay: rawStep.delay } };
  if (rawStep.press != null) return { method: "press", params: { key: String(rawStep.press) } };
  if (rawStep.waitSelector != null) return { method: "waitSelector", params: { target: String(rawStep.waitSelector), state: rawStep.state, timeout: rawStep.timeout } };
  if (rawStep.waitLoad != null) return { method: "waitLoad", params: { state: typeof rawStep.waitLoad === "string" ? rawStep.waitLoad : "load", timeout: rawStep.timeout } };
  if (rawStep.wait != null) {
    if (typeof rawStep.wait === "number") return { method: "waitTimeout", params: { ms: rawStep.wait } };
    if (typeof rawStep.wait === "string") return { method: "waitSelector", params: { target: rawStep.wait, state: rawStep.state, timeout: rawStep.timeout } };
  }
  if (rawStep.snapshot != null) return { method: "snapshot", params: typeof rawStep.snapshot === "object" ? rawStep.snapshot : { interactive: rawStep.interactive === true, filter: rawStep.filter } };
  if (rawStep.screenshot != null) return { method: "screenshot", params: typeof rawStep.screenshot === "object" ? rawStep.screenshot : { fullPage: Boolean(rawStep.fullPage), path: rawStep.path } };
  if (rawStep.get != null) return { method: "get", params: { field: String(rawStep.get), target: rawStep.target ? String(rawStep.target) : undefined } };
  if (rawStep.assert != null) return { method: "assert", params: typeof rawStep.assert === "object" ? rawStep.assert : { field: "text", op: "contains", value: String(rawStep.assert) } };
  if (rawStep.expect != null) return { method: "expect", params: { instruction: String(rawStep.expect) } };
  if (rawStep.act != null) return { method: "act", params: { instruction: String(rawStep.act) } };
  if (rawStep.evaluate != null) return { method: "evaluate", params: { expression: String(rawStep.evaluate) } };
  throw new Error(`batch 第 ${index + 1} 步缺少可识别的动作字段`);
}

async function runBatch(params = {}) {
  let rawSteps = params.steps;
  if (!Array.isArray(rawSteps) && params.file) {
    const raw = await readFile(String(params.file), "utf8");
    const parsed = JSON.parse(raw);
    rawSteps = Array.isArray(parsed) ? parsed : parsed?.steps;
  }
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error("batch 需要非空的步骤数组");
  }
  const stopOnFail = params.stopOnFail !== false;
  const startedAll = Date.now();
  const results = [];
  let completed = 0;
  let failedError = null;
  let failedStep = null;

  for (let i = 0; i < rawSteps.length; i += 1) {
    const stepStarted = Date.now();
    let spec;
    try {
      spec = normalizeBatchStep(rawSteps[i], i);
      if (spec.method === "batch" || spec.method === "start" || spec.method === "stop") {
        throw new Error(`batch 不支持嵌套执行 ${spec.method}`);
      }
      const data = await dispatch(spec.method, spec.params);
      const failed = (spec.method === "assert" || spec.method === "expect") && isAssertionFailure(data);
      const entry = {
        index: i,
        action: spec.method,
        ok: !failed,
        durationMs: Date.now() - stepStarted,
        data: serializeResult(data),
      };
      results.push(entry);
      if (failed) {
        failedError = data?.message || data?.reason || "断言失败";
        failedStep = i;
        if (stopOnFail) break;
      } else {
        completed += 1;
      }
    } catch (error) {
      const message = String(error?.message ?? error);
      results.push({
        index: i,
        action: spec?.method ?? "unknown",
        ok: false,
        durationMs: Date.now() - stepStarted,
        error: message,
      });
      failedError = message;
      failedStep = i;
      if (stopOnFail) break;
    }
  }

  let tracePath = null;
  if (failedError != null && params.traceOnFail === true) {
    const traced = await collectTrace({ fullPage: true }).catch(() => null);
    tracePath = traced?.tracePath ?? null;
  }
  return {
    ok: failedError == null,
    completed,
    total: rawSteps.length,
    durationMs: Date.now() - startedAll,
    ...(failedError != null ? { failedStep, error: failedError } : {}),
    ...(tracePath ? { tracePath } : {}),
    results,
  };
}

async function collectTrace(params = {}) {
  const page = await activePage();
  const key = pageKey(page);
  const traceDir = params.dir ? path.resolve(String(params.dir)) : path.join(automationDir(), "traces");
  await mkdir(traceDir, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
  const shotPath = path.join(traceDir, `${stamp}.jpg`);
  const shot = await screenshot({ path: shotPath, fullPage: Boolean(params.fullPage), format: "jpeg", quality: 75 }).catch(() => null);
  const snap = await snapshot({ interactive: true }).catch(() => null);
  await diagnostics.ensurePage(page, key, { force: true }).catch(() => {});
  const meta = await diagnostics.drainAndReadMeta(page, key).catch(() => null);
  const diag = diagnostics.getSummary(key);
  let url = meta?.url ?? null;
  let title = meta?.title ?? null;
  if (url == null || title == null) {
    const [fallbackUrl, fallbackTitle] = await Promise.all([
      url == null ? pageUrl(page).catch(() => null) : Promise.resolve(url),
      title == null ? callFirst(page, ["title"], []).catch(() => null) : Promise.resolve(title),
    ]);
    url = fallbackUrl;
    title = fallbackTitle;
  }
  const bundle = {
    at: new Date().toISOString(),
    url,
    title,
    screenshotPath: shot?.path ?? null,
    snapshot: snap ? { refCount: snap.refCount ?? 0, tree: snap.tree ?? null } : null,
    diagnostics: diag,
  };
  const tracePath = path.join(traceDir, `${stamp}.trace.json`);
  await writeFile(tracePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  return { tracePath, screenshotPath: bundle.screenshotPath, url, title, errorCount: diag.errorCount };
}

function serializeResult(result) {
  try {
    return JSON.parse(JSON.stringify(result ?? null));
  } catch {
    return String(result);
  }
}

async function lightweightPageMeta(resolvedPage, preReadMeta = null) {
  if (!session) return null;
  const page = resolvedPage ?? await activePage().catch(() => null);
  if (!page) return null;
  let url = preReadMeta?.url ?? null;
  let title = preReadMeta?.title ?? null;
  if (url == null || title == null) {
    const [fallbackUrl, fallbackTitle] = await Promise.all([
      url == null ? pageUrl(page).catch(() => null) : Promise.resolve(url),
      title == null ? callFirst(page, ["title"], []).catch(() => null) : Promise.resolve(title),
    ]);
    url = fallbackUrl;
    title = fallbackTitle;
  }
  return {
    running: true,
    pageId: page.pageId ?? null,
    pageIndex: session.pageIndex,
    url,
    title,
  };
}

async function ensureSessionInDaemon(method, targetTab) {
  if (session && method !== "start" && Date.now() - (session.lastHealthyAt || 0) < SESSION_HEALTH_TTL_MS) {
    return;
  }
  const health = await browserSessionHealth(session);
  if (health.running) {
    if (session) session.lastHealthyAt = Date.now();
    return;
  }
  if (session) session.lastHealthyAt = 0;
  if (targetTab !== undefined) {
    throw new Error("目标标签所在的浏览器未运行，请先打开浏览器并用 tab list 获取当前 pageId");
  }
  const config = await loadCliConfig();
  await startSession({
    env: config.env ?? "local",
    headed: config.headed !== false,
    persistAuth: config.persistAuth !== false,
    authProfile: config.authProfile || "default",
    model: config.model || undefined,
    modelApiKey: config.modelApiKey || undefined,
    browserbaseApiKey: config.browserbaseApiKey || undefined,
    browserbaseProjectId: config.browserbaseProjectId || undefined,
    cdpUrl: config.cdpUrl || undefined,
  });
  if (session) session.lastHealthyAt = Date.now();
  const defaultUrl = resolveBrowseUrl(String(config.url ?? "").trim());
  if (defaultUrl && method !== "open" && method !== "start") {
    await dispatch("open", { url: defaultUrl }).catch(() => {});
  }
}

async function handleRpc(method, params) {
  const { targetTab, _cliMeta, ...commandParams } = params;
  if (targetTab !== undefined && !TAB_TARGET_METHODS.has(method) && method !== "status") {
    throw new Error("此命令不支持指定标签");
  }
  if (_cliMeta?.autoStart) {
    await ensureSessionInDaemon(method, targetTab);
  }
  const trackDiag = DIAG_ACTION_METHODS.has(method);
  const wantsPageMeta = Boolean(_cliMeta?.includePageMeta) && method !== "status" && method !== "stop" && method !== "ping";
  let diagBeforeSeq = 0;
  let postPage = null;
  let postMeta = null;
  let result;
  try {
    result = serializeResult(await executeOnTab(session, targetTab, async () => {
      if (trackDiag && session) {
        const prePage = await activePage().catch(() => null);
        if (prePage) await diagnostics.ensurePage(prePage, pageKey(prePage));
        diagBeforeSeq = diagnostics.cursor();
      }
      const out = await dispatch(method, commandParams);
      if (session && (trackDiag || wantsPageMeta)) {
        postPage = await activePage().catch(() => null);
        if (postPage && trackDiag) {
          const key = pageKey(postPage);
          if (wantsPageMeta) {
            postMeta = await diagnostics.drainAndReadMeta(postPage, key);
          } else {
            await diagnostics.drainPage(postPage, key);
          }
        }
      }
      return out;
    }));
    if (session) session.lastHealthyAt = Date.now();
  } catch (error) {
    if (session) session.lastHealthyAt = 0;
    throw error;
  }
  if (wantsPageMeta) {
    const pageMeta = await lightweightPageMeta(postPage, postMeta).catch(() => null);
    if (trackDiag && pageMeta && session && postPage) {
      const delta = diagnostics.deltaErrorsSince(pageKey(postPage), diagBeforeSeq);
      if (delta) pageMeta.diagnostics = delta;
    }
    return { _envelope: true, result, pageMeta };
  }
  return result;
}

const executeRpc = createSerialExecutor();

function handleStdinLine(line, writeFn) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch (error) {
    writeFn({ id: 0, ok: false, error: `非法 JSON：${error.message}` });
    return;
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    writeFn({ id: 0, ok: false, error: "RPC 请求必须是 JSON 对象" });
    return;
  }
  const id = request.id ?? 0;
  if (typeof request.method !== "string" || !request.method.trim()) {
    writeFn({ id, ok: false, error: "RPC 请求缺少有效的 method" });
    return;
  }
  const method = request.method;
  const rawParams = request.params;
  if (rawParams != null && (typeof rawParams !== "object" || Array.isArray(rawParams))) {
    writeFn({ id, ok: false, error: "RPC params 必须是 JSON 对象" });
    return;
  }
  const params =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams : {};
  executeRpc(() => handleRpc(method, params))
    .then((result) => writeFn({ id, ok: true, result }))
    .catch((error) => writeFn({ id, ok: false, error: String(error?.message ?? error) }));
}

function automationDir() {
  return path.join(os.homedir(), ".wise", "stagehand-automation");
}

function authProfileDir(profile) {
  return path.join(automationDir(), "profiles", sanitizeAuthProfileName(profile));
}

function authStateFile(profile) {
  return path.join(automationDir(), "auth", `${sanitizeAuthProfileName(profile)}.json`);
}

async function activeContext() {
  if (!session) throw new Error("浏览器会话未启动");
  if (session.kind === "v4") {
    return session.browser?.context ?? session.stagehand?.browser?.context ?? session.stagehand?.context;
  }
  return session.stagehand?.context ?? session.stagehand?.browser?.context;
}

async function readCookies() {
  const context = await activeContext();
  if (typeof context?.cookies === "function") return await context.cookies();
  return [];
}

async function readStorageState() {
  const context = await activeContext();
  if (typeof context?.storageState === "function") return await context.storageState();
  return { cookies: await readCookies(), origins: [] };
}

async function applyStorageState(state) {
  const context = await activeContext();
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  if (cookies.length && typeof context?.addCookies === "function") {
    await context.addCookies(cookies);
  }
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  const page = await activePage().catch(() => null);
  if (!page?.evaluate) return { cookies: cookies.length, origins: origins.length };
  for (const origin of origins) {
    const items = Array.isArray(origin?.localStorage) ? origin.localStorage : [];
    if (!origin?.origin || items.length === 0) continue;
    try {
      await callFirst(page, ["goto", "open"], [origin.origin, { waitUntil: "domcontentloaded" }]);
      await page.evaluate((entries) => {
        for (const item of entries) {
          if (item?.name != null) localStorage.setItem(String(item.name), String(item.value ?? ""));
        }
      }, items);
    } catch {
      // origin restore is best-effort
    }
  }
  return { cookies: cookies.length, origins: origins.length };
}

async function snapshotExists(profile) {
  return existsSync(authStateFile(profile));
}

async function hydrateAuthIfNeeded(env, profile) {
  if (env === "cdp") return;
  const file = authStateFile(profile);
  if (!existsSync(file)) return;
  try {
    const cookies = await readCookies().catch(() => []);
    if (cookies.length > 0) return;
    const state = JSON.parse(await readFile(file, "utf8"));
    await applyStorageState(state);
  } catch {
    // snapshot hydrate is optional
  }
}

async function collectAuthStatus(profileName, runningOverride) {
  const profile = sanitizeAuthProfileName(profileName || session?.authProfile || "default");
  const persist = session ? session.persistAuth !== false : true;
  const env = session?.env || "local";
  const running = runningOverride ?? (await browserSessionHealth(session)).running;
  let cookies = [];
  if (running) {
    cookies = await readCookies().catch(() => []);
  }
  const snapshot = await snapshotExists(profile);
  let snapshotCookies = 0;
  if (snapshot) {
    try {
      const state = JSON.parse(await readFile(authStateFile(profile), "utf8"));
      snapshotCookies = Array.isArray(state.cookies) ? state.cookies.length : 0;
    } catch {
      snapshotCookies = 0;
    }
  }
  const cookieCount = cookies.length || snapshotCookies;
  const domains = [...new Set(cookies.map((item) => item.domain).filter(Boolean))].slice(0, 8);
  const payload = {
    persist,
    profile,
    env,
    running,
    snapshot,
    snapshotPath: snapshot ? authStateFile(profile) : null,
    userDataDir: session?.userDataDir || (persist && env === "local" ? authProfileDir(profile) : null),
    cookieCount,
    domains,
  };
  payload.summary = summarizeAuthState(payload);
  return payload;
}

async function saveAuthSnapshot(profileName) {
  const profile = sanitizeAuthProfileName(profileName || session?.authProfile || "default");
  const state = await readStorageState();
  const file = authStateFile(profile);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  const cookieCount = Array.isArray(state.cookies) ? state.cookies.length : 0;
  return { path: file, profile, cookieCount };
}

async function loadAuthSnapshot(profileName) {
  const profile = sanitizeAuthProfileName(profileName || session?.authProfile || "default");
  const file = authStateFile(profile);
  if (!existsSync(file)) throw new Error(`没有登录态快照：${file}。先在有窗口时登录并执行 wise browse auth save`);
  const state = JSON.parse(await readFile(file, "utf8"));
  const applied = await applyStorageState(state);
  return { path: file, profile, ...applied };
}

async function clearAuthSnapshot(profileName, purge) {
  const profile = sanitizeAuthProfileName(profileName || "default");
  const file = authStateFile(profile);
  if (existsSync(file)) await unlink(file);
  if (purge) {
    if (session) throw new Error("请先 wise browse stop，再清除持久档案目录");
    const dir = authProfileDir(profile);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  }
  return { profile, cleared: true, purge: Boolean(purge) };
}

async function listAuthSnapshots() {
  const dir = path.join(automationDir(), "auth");
  const names = await readdir(dir).catch(() => []);
  const items = [];
  for (const name of names.filter((item) => item.endsWith(".json"))) {
    const file = path.join(dir, name);
    try {
      const state = JSON.parse(await readFile(file, "utf8"));
      items.push({
        profile: name.replace(/\.json$/, ""),
        path: file,
        cookieCount: Array.isArray(state.cookies) ? state.cookies.length : 0,
      });
    } catch {
      items.push({ profile: name.replace(/\.json$/, ""), path: file, cookieCount: 0 });
    }
  }
  return { count: items.length, items };
}

async function waitForLogin(params = {}) {
  const profile = sanitizeAuthProfileName(params.profile || session?.authProfile || "default");
  const timeout = Number(params.timeout ?? 180_000);
  const target = params.target || params.selector;
  const page = await activePage();
  const startUrl = (await pageUrl(page)) ?? "";
  const startCookies = await readCookies().catch(() => []);
  const deadline = Date.now() + Math.max(5_000, timeout);
  let last = looksLoggedIn({ url: startUrl, cookies: startCookies, startUrl, startCookieCount: startCookies.length });
  while (Date.now() < deadline) {
    if (target) {
      try {
        const probe = await dispatch("is", { state: "visible", target });
        if (probe?.value) {
          last = { ok: true, reason: `已出现 ${target}` };
          break;
        }
      } catch {
        // keep waiting
      }
    }
    const url = (await pageUrl(page)) ?? "";
    const cookies = await readCookies().catch(() => []);
    last = looksLoggedIn({ url, cookies, startUrl, startCookieCount: startCookies.length });
    if (last.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!last.ok) throw new Error(`等待登录超时：${last.reason}`);
  const saved = await saveAuthSnapshot(profile);
  return { ...last, ...saved };
}

function socketPath() {
  return process.env.WISE_BROWSE_SOCK || path.join(automationDir(), "daemon.sock");
}

function pidPath() {
  return process.env.WISE_BROWSE_SOCK ? `${socketPath()}.pid` : path.join(automationDir(), "daemon.pid");
}

function configPath() {
  return process.env.WISE_BROWSE_CONFIG || path.join(automationDir(), "config.json");
}

let cliConfigCache = null;

async function loadCliConfig() {
  const file = configPath();
  try {
    const info = await stat(file);
    if (
      cliConfigCache &&
      cliConfigCache.file === file &&
      cliConfigCache.mtimeMs === info.mtimeMs &&
      cliConfigCache.size === info.size
    ) {
      return cliConfigCache.data;
    }
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    cliConfigCache = { file, mtimeMs: info.mtimeMs, size: info.size, data };
    return data;
  } catch {
    cliConfigCache = null;
    return {};
  }
}

function isPidAlive(pid) {
  return isProcessAlive(pid);
}

async function readDaemonPid() {
  try {
    const pid = Number((await readFile(pidPath(), "utf8")).trim());
    return Number.isInteger(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

function connectSocket(timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath());
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("连接浏览器守护进程超时"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function callDaemon(method, params, timeoutMs = 180_000) {
  const socket = await connectSocket();
  return requestSocket(socket, { id: 1, method, params: params ?? {} }, timeoutMs);
}

async function callDaemonSingleTrip(method, params, { autoStart = false, includePageMeta = false, timeoutMs = 180_000 } = {}) {
  let socket;
  try {
    socket = await connectSocket();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ECONNREFUSED" || !isPidAlive(await readDaemonPid())) {
      await ensureDaemon();
      socket = await connectSocket();
    } else {
      throw error;
    }
  }
  const wireParams = (autoStart || includePageMeta)
    ? { ...(params ?? {}), _cliMeta: { autoStart, includePageMeta } }
    : (params ?? {});
  const reply = await requestSocket(socket, { id: 1, method, params: wireParams }, timeoutMs);
  if (reply && typeof reply === "object" && reply._envelope === true) {
    return { result: reply.result, pageMeta: reply.pageMeta ?? null };
  }
  return { result: reply, pageMeta: null };
}

async function daemonReachable(timeoutMs = 400) {
  try {
    const socket = await connectSocket(timeoutMs);
    socket.end();
    return true;
  } catch {
    return false;
  }
}

async function spawnDaemon() {
  await mkdir(automationDir(), { recursive: true });
  const script = fileURLToPath(import.meta.url);
  const logPath = `${socketPath()}.log`;
  await mkdir(path.dirname(logPath), { recursive: true });
  const log = await open(logPath, "a", 0o600);
  let spawnError;
  const child = spawn(process.execPath, [script, "--daemon"], {
    detached: true,
    stdio: ["ignore", log.fd, log.fd],
    cwd: path.dirname(script),
    env: {
      ...process.env,
      STAGEHAND_SCREENSHOT_DIR:
        process.env.STAGEHAND_SCREENSHOT_DIR || path.join(automationDir(), "screenshots"),
    },
  });
  child.once("error", (error) => { spawnError = error; });
  child.unref();
  await log.close();
  const startedAt = Date.now();
  const deadline = startedAt + 12_000;
  let pollDelayMs = 20;
  while (Date.now() < deadline) {
    if (await daemonReachable(150)) return;
    if (spawnError) throw new Error(`启动浏览器守护进程失败：${spawnError.message}。日志：${logPath}`);
    if (Date.now() - startedAt > 1000 && child.exitCode != null && child.exitCode !== 0) {
      // Another launcher may own the lock but not have bound its socket yet.
      const pid = await readDaemonPid();
      const owner = await readFile(path.join(`${socketPath()}.lock`, "owner.json"), "utf8")
        .then((value) => JSON.parse(value).pid).catch(() => 0);
      if (!isPidAlive(pid) && !isPidAlive(owner)) throw new Error(`浏览器守护进程启动失败。日志：${logPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    pollDelayMs = Math.min(100, Math.round(pollDelayMs * 1.6));
  }
  throw new Error(`连接浏览器守护进程超时。日志：${logPath}`);
}

async function ensureDaemon() {
  if (await daemonReachable()) return;
  const pid = await readDaemonPid();
  if (isPidAlive(pid)) {
    throw new Error(`浏览器守护进程 ${pid} 仍在运行但连接不可用，请先停止该自动化进程。日志：${socketPath()}.log`);
  }
  await spawnDaemon();
}

async function runDaemonServer() {
  await mkdir(automationDir(), { recursive: true });
  const sock = socketPath();
  const release = await acquireProcessLock(`${sock}.lock`);
  if (await daemonReachable()) { await release(); return; }
  if (isPidAlive(await readDaemonPid())) {
    await release();
    throw new Error("已有浏览器守护进程尚未就绪，拒绝覆盖其连接");
  }
  // Only the lock owner may remove a stale endpoint.
  await unlink(sock).catch((error) => { if (error.code !== "ENOENT") throw error; });
  let closing = false;
  let lastActivityAt = Date.now();
  const config = await loadCliConfig();
  const envIdle = process.env.WISE_BROWSE_IDLE_MS != null ? Number(process.env.WISE_BROWSE_IDLE_MS) : NaN;
  const cfgIdle = config.idleTimeoutMs != null ? Number(config.idleTimeoutMs) : NaN;
  const idleTimeoutMs = Number.isFinite(envIdle)
    ? Math.max(0, envIdle)
    : Number.isFinite(cfgIdle)
      ? Math.max(0, cfgIdle)
      : DEFAULT_IDLE_TIMEOUT_MS;
  const server = net.createServer((socket) => {
    // A CLI can time out or exit while its command is still in the serial queue.
    socket.on("error", () => {});
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    socket.once("close", () => rl.close());
    rl.on("line", (line) => {
      if (closing) { socket.end(); return; }
      lastActivityAt = Date.now();
      handleStdinLine(line, (payload) => {
        lastActivityAt = Date.now();
        if (socket.destroyed || socket.writableEnded) return;
        try {
          socket.write(`${JSON.stringify(payload)}\n`);
        } catch {
          // ignore
        }
      });
    });
  });
  let idleTimer = null;
  try {
    await new Promise((resolve, reject) => {
      server.listen(sock, resolve);
      server.once("error", reject);
    });
    await writeFile(pidPath(), `${process.pid}\n`, "utf8");
    if (idleTimeoutMs > 0) {
      const checkEvery = Math.max(1000, Math.min(30_000, Math.floor(idleTimeoutMs / 2)));
      idleTimer = setInterval(() => {
        if (closing || !session) return;
        if (Date.now() - lastActivityAt >= idleTimeoutMs) {
          void executeRpc(() => {
            if (session && Date.now() - lastActivityAt >= idleTimeoutMs) {
              return stopSession();
            }
          }).catch(() => {});
        }
      }, checkEvery);
      idleTimer.unref?.();
    }
  } catch (error) {
    if (idleTimer) clearInterval(idleTimer);
    server.close();
    await release();
    throw error;
  }
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearInterval(idleTimer);
    await executeRpc(() => stopSession()).catch(() => {});
    try {
      server.close();
    } catch {
      // ignore
    }
    if (await readDaemonPid() === process.pid) {
      await unlink(sock).catch(() => {});
      await unlink(pidPath()).catch(() => {});
    }
    await release();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function runStdinRpc() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => handleStdinLine(line, send));
  rl.on("close", async () => {
    await executeRpc(() => stopSession()).catch(() => {});
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await executeRpc(() => stopSession()).catch(() => {});
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await executeRpc(() => stopSession()).catch(() => {});
    process.exit(0);
  });
}

async function whichBrowse() {
  const parts = String(process.env.PATH ?? "").split(path.delimiter);
  for (const dir of parts) {
    const candidate = path.join(dir, process.platform === "win32" ? "browse.cmd" : "browse");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function runBrowsePassthrough(args) {
  const browse = await whichBrowse();
  if (!browse) {
    throw new Error("未找到 browse CLI。云端 / Skills 命令需要：npm install -g browse");
  }
  const child = spawn(browse, ["--json", "--session", "wise-cli", ...args], {
    stdio: "inherit",
    env: { ...process.env, BROWSE_LOAD_DOTENV: "0" },
  });
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

async function ensureSession(parsed) {
  if (!parsed.needsSession) return;
  const ping = await callDaemon("ping", {});
  if (ping?.hasSession) return;
  if (parsed.params?.targetTab !== undefined) {
    throw new Error("目标标签所在的浏览器未运行，请先打开浏览器并用 tab list 获取当前 pageId");
  }
  const config = await loadCliConfig();
  await callDaemon("start", {
    env: config.env ?? "local",
    headed: config.headed !== false,
    persistAuth: config.persistAuth !== false,
    authProfile: config.authProfile || "default",
    model: config.model || undefined,
    modelApiKey: config.modelApiKey || undefined,
    browserbaseApiKey: config.browserbaseApiKey || undefined,
    browserbaseProjectId: config.browserbaseProjectId || undefined,
    cdpUrl: config.cdpUrl || undefined,
  });
  const defaultUrl = resolveBrowseUrl(String(config.url ?? "").trim());
  if (defaultUrl && parsed.method !== "open" && parsed.method !== "start") {
    await callDaemon("open", { url: defaultUrl }).catch(() => {});
  }
}

async function loadSuiteFromParsed(parsed) {
  if (parsed.suite) return parsed.suite;
  const file = String(parsed.file ?? "").trim();
  if (!file) {
    throw new Error("accept / test 需要 --file 套件或 --check 列表");
  }
  const raw = await readFile(file, "utf8");
  const suite = parseSuiteDocument(JSON.parse(raw));
  if (parsed.url && suite.steps[0]?.action !== "open") {
    suite.steps.unshift({
      id: "open-cli",
      action: "open",
      url: parsed.url,
      label: `打开 ${parsed.url}`,
    });
  }
  if (parsed.screenshotOnFail === false) suite.screenshotOnFail = false;
  if (parsed.stopOnFail === true) suite.stopOnFail = true;
  if (parsed.name) suite.name = parsed.name;
  if (Number.isFinite(Number(parsed.retries))) suite.retries = Math.max(0, Number(parsed.retries));
  return suite;
}

async function executeSuiteStep(step) {
  const item = {
    id: step.id,
    action: step.action,
    label: step.label,
    passed: true,
    message: "",
    soft: step.soft === true,
  };
  if (step.action === "open") {
    const url = resolveBrowseUrl(step.url) || step.url;
    await callDaemon("open", { url });
    item.message = `已打开 ${url}`;
    return item;
  }
  if (step.action === "wait") {
    if (step.target) {
      await callDaemon("waitSelector", {
        target: step.target,
        state: step.state || "visible",
        timeout: step.ms || undefined,
      });
      item.message = `已等待 ${step.target}`;
    } else {
      const ms = Number(step.ms) || 1000;
      await callDaemon("waitTimeout", { ms });
      item.message = `已等待 ${ms}ms`;
    }
    return item;
  }
  if (step.action === "screenshot") {
    const shot = await callDaemon("screenshot", {
      fullPage: step.fullPage !== false,
      path: step.path,
    });
    item.message = shot?.path ? `截图 ${shot.path}` : "已截图";
    item.screenshot = shot?.path ?? shot;
    return item;
  }
  if (step.action === "act") {
    await callDaemon("act", { instruction: step.instruction });
    item.message = `已操作：${step.instruction}`;
    return item;
  }
  if (step.action === "expect") {
    const result = await callDaemon("expect", { instruction: step.instruction });
    return { ...item, ...result, passed: result.passed !== false, soft: step.soft === true };
  }
  if (step.action === "assert") {
    const result = await callDaemon("assert", step.spec);
    return { ...item, ...result, passed: result.passed !== false, soft: step.soft === true };
  }
  throw new Error(`未知步骤：${step.action}`);
}

async function runSuiteStep(step, suiteRetries) {
  const retries = Number.isFinite(Number(step.retries))
    ? Math.max(0, Number(step.retries))
    : Math.max(0, Number(suiteRetries) || 0);
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const started = Date.now();
    try {
      last = await executeSuiteStep(step);
    } catch (error) {
      last = {
        id: step.id,
        action: step.action,
        label: step.label,
        passed: false,
        message: String(error?.message ?? error),
        soft: step.soft === true,
      };
    }
    last.durationMs = Date.now() - started;
    last.attempt = attempt + 1;
    if (last.passed !== false) return last;
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  return last;
}

async function writeSuiteArtifacts(report) {
  const dir = path.join(automationDir(), "reports");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(dir, `${stamp}-${report.kind}.json`);
  const mdPath = path.join(dir, `${stamp}-${report.kind}.md`);
  report.reportPath = jsonPath;
  report.markdownPath = mdPath;
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(mdPath, formatMarkdownReport(report), "utf8");
  await writeFile(
    path.join(dir, "latest.json"),
    `${JSON.stringify(summarizeLatestPointer(report), null, 2)}\n`,
    "utf8",
  );
  return report;
}

async function runSuiteCli(parsed) {
  const suite = await loadSuiteFromParsed(parsed);
  await ensureDaemon();
  await ensureSession({
    needsSession: true,
    method: suite.steps[0]?.action === "open" ? "open" : "assert",
  });
  const results = [];
  for (const step of suite.steps) {
    const item = await runSuiteStep(step, suite.retries);
    if (item.passed === false && suite.screenshotOnFail && !item.screenshot) {
      try {
        const shot = await callDaemon("screenshot", { fullPage: true });
        item.screenshot = shot?.path ?? shot;
      } catch {
        // evidence is best-effort
      }
    }
    results.push(item);
    const hardFail = item.passed === false && item.soft !== true;
    if (hardFail && suite.stopOnFail) break;
  }
  const report = buildSuiteReport({
    kind: parsed.suiteKind,
    name: suite.name,
    results,
    screenshotOnFail: suite.screenshotOnFail,
  });
  try {
    await writeSuiteArtifacts(report);
  } catch {
    // report file is optional if home is not writable
  }
  process.stdout.write(`${JSON.stringify(formatCliOutput(parsed.suiteKind, report), null, 2)}\n`);
  if (!report.passed) process.exitCode = 1;
}

async function runReportCli(parsed) {
  const dir = path.join(automationDir(), "reports");
  if (parsed.action === "list") {
    const names = await readdir(dir).catch(() => []);
    const jsons = names
      .filter((name) => name.endsWith(".json") && name !== "latest.json")
      .sort()
      .reverse()
      .slice(0, 20);
    const items = [];
    for (const name of jsons) {
      try {
        const report = JSON.parse(await readFile(path.join(dir, name), "utf8"));
        items.push({
          name: report.name,
          passed: report.passed,
          summary: report.summary,
          at: report.at,
          path: path.join(dir, name),
        });
      } catch {
        // skip unreadable reports
      }
    }
    process.stdout.write(
      `${JSON.stringify(formatCliOutput("report", { action: "list", count: items.length, items }), null, 2)}\n`,
    );
    return;
  }
  const pointerPath = path.join(dir, "latest.json");
  try {
    const pointer = JSON.parse(await readFile(pointerPath, "utf8"));
    let report = pointer;
    if (pointer.jsonPath) {
      try {
        report = { ...JSON.parse(await readFile(pointer.jsonPath, "utf8")), ...pointer };
      } catch {
        // pointer is enough for the summary
      }
    }
    process.stdout.write(`${JSON.stringify(formatCliOutput("report", { found: true, ...report }), null, 2)}\n`);
    if (report.passed === false) process.exitCode = 1;
  } catch {
    process.stdout.write(
      `${JSON.stringify(formatCliOutput("report", { found: false, summary: "还没有验收报告" }), null, 2)}\n`,
    );
  }
}

async function runInitCli(parsed) {
  const file = path.resolve(String(parsed.file || "login.accept.json"));
  if (existsSync(file) && parsed.force !== true) {
    throw new Error(`套件已存在：${file}。加 --force 覆盖`);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(DEFAULT_ACCEPT_SUITE, null, 2)}\n`, "utf8");
  process.stdout.write(
    `${JSON.stringify(formatCliOutput("init", { path: file, name: DEFAULT_ACCEPT_SUITE.name }), null, 2)}\n`,
  );
}

async function runCli(argv) {
  if (argv[0] === "update" && (argv.length === 1 || (argv.length === 2 && argv[1] === "--background"))) {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const background = argv[1] === "--background";
    if (!existsSync(path.join(dir, ".wise-managed"))) {
      if (background) return;
      throw new Error("请先通过 Wise 安装浏览器运行时");
    }
    const result = await prepareRuntime(dir, { enabled: true, force: !background }).catch((error) => {
      if (background) return null;
      throw error;
    });
    if (!background) process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const parsed = parseWiseBrowseArgv(argv);
  if (parsed.kind === "help") {
    process.stdout.write(`${WISE_BROWSE_HELP}\n`);
    return;
  }
  if (parsed.kind === "daemon") {
    await runDaemonServer();
    return;
  }
  if (parsed.kind === "mcp") {
    const { runMcpServer } = await import("./mcp.mjs");
    await runMcpServer({ callDaemonSingleTrip, daemonReachable, readDaemonPid, isPidAlive });
    return;
  }
  if (parsed.kind === "error") {
    throw new Error(parsed.error);
  }
  if (parsed.kind === "browse") {
    await runBrowsePassthrough(parsed.args);
    return;
  }
  if (parsed.kind === "suite") {
    await runSuiteCli(parsed);
    return;
  }
  if (parsed.kind === "report") {
    await runReportCli(parsed);
    return;
  }
  if (parsed.kind === "init") {
    await runInitCli(parsed);
    return;
  }
  const skipDaemon =
    parsed.method === "status" ||
    parsed.method === "stop" ||
    parsed.method === "ping" ||
    parsed.method === "authStatus" ||
    parsed.method === "authList" ||
    parsed.method === "authClear";
  if (skipDaemon && !(await daemonReachable())) {
    if (parsed.method === "status") {
      process.stdout.write(
        `${JSON.stringify(formatCliOutput("status", { running: false, kind: null, url: null, title: null, pageCount: 0 }, { running: false }), null, 2)}\n`,
      );
      return;
    }
    if (parsed.method === "stop") {
      process.stdout.write(`${JSON.stringify(formatCliOutput("stop", { stopped: false }), null, 2)}\n`);
      return;
    }
    if (parsed.method === "authStatus") {
      const result = await collectAuthStatus(parsed.params?.profile);
      process.stdout.write(`${JSON.stringify(formatCliOutput("authStatus", result), null, 2)}\n`);
      return;
    }
    if (parsed.method === "authList") {
      const result = await listAuthSnapshots();
      process.stdout.write(`${JSON.stringify(formatCliOutput("authList", result), null, 2)}\n`);
      return;
    }
    if (parsed.method === "authClear") {
      const result = await clearAuthSnapshot(parsed.params?.profile, parsed.params?.purge === true);
      process.stdout.write(`${JSON.stringify(formatCliOutput("authClear", result), null, 2)}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify({ pong: true, hasSession: false }, null, 2)}\n`);
    return;
  }
  const waitMs =
    parsed.method === "authWait"
      ? Math.max(180_000, Number(parsed.params?.timeout ?? 180_000) + 15_000)
      : 180_000;
  const wantsPageMeta = parsed.method !== "status" && parsed.method !== "stop" && parsed.method !== "ping";
  const { result, pageMeta } = await callDaemonSingleTrip(parsed.method, parsed.params, {
    autoStart: parsed.needsSession,
    includePageMeta: wantsPageMeta,
    timeoutMs: waitMs,
  });
  const page = parsed.method === "status" && result && typeof result === "object"
    ? result
    : pageMeta;
  process.stdout.write(`${JSON.stringify(formatCliOutput(parsed.method, result, page), null, 2)}\n`);
  if ((parsed.method === "assert" || parsed.method === "expect") && isAssertionFailure(result)) {
    process.exitCode = 1;
  }
  if (parsed.method === "batch" && result && typeof result === "object" && result.ok === false) {
    process.exitCode = 1;
  }
  if (parsed.method === "stop") {
    const pid = await readDaemonPid();
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

const cliArgv = process.argv.slice(2);
if (cliArgv.length > 0) {
  runCli(cliArgv).catch((error) => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  });
} else {
  runStdinRpc();
}
