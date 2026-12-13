//! Wise 内置浏览器顶级自动操作引擎（参考 Antigravity 架构）：
//!
//! 直接操作 Wise 主窗口内嵌的原生子 webview（`web-preview-*`），无需启动外部 Chromium，
//! 共享持久化登录态，毫秒级响应：
//! - 确定性 `@e1`/`@e2` 交互快照（支持 Shadow DOM、同源 iframe、`--diff` 增量输出）
//! - 顺滑拟真 DOM 操作（click/fill/type/select/press/hover/scroll/wait/get/eval/assert/batch）
//! - Antigravity 风格页面内 AI 光标/涟漪视觉反馈 + 面板高亮边框事件
//! - macOS 原生 `WKWebView::takeSnapshotWithConfiguration:` 零权限高速截图（支持 `--som` 编号标注）

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

use crate::collaboration::error::{codes, CResult, CollabError};
use crate::collaboration::open_web;
use crate::web_preview;

const DEFAULT_EVAL_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS: u64 = 12_000;
const DEFAULT_IDLE_WAIT_TIMEOUT_MS: u64 = 6_000;
const DEFAULT_OPEN_WAIT_TIMEOUT_MS: u64 = 12_000;
const DEFAULT_AUTO_WAIT_MS: u64 = 800;
const DEFAULT_BATCH_AUTO_WAIT_MS: u64 = 1_500;
const WAIT_POLL_INTERVAL_MS: u64 = 40;
const RUNTIME_VERSION: u32 = 16;
const DEFAULT_SCREENSHOT_MAX_PX: f64 = 1280.0;

/// 页面加载前注入的超轻量诊断与网络空闲探针（仅驻留页面内存，不暴露任何 Tauri IPC）：
/// 从第一毫秒起捕获 console.error/warn/log、未捕获异常、fetch/XHR 请求状态与在途请求数，
/// 供 `wise web diagnostics` / `console` / `network` / `wait --idle` 零延迟读取。
pub const EARLY_DIAGNOSTICS_INIT_JS: &str = r##"
(() => {
  // 仅在顶层主文档注入探针：避免干扰富文本编辑器（如 UEditor）或第三方 sandboxed iframe 的初始化。
  try {
    if (window !== window.top) return;
  } catch (_) {
    return;
  }
  if (window.__wiseProbe && window.__wiseProbe.v === 5) return;
  const MAX_LOGS = 200;
  const MAX_NET = 200;
  const MAX_ERR = 100;
  const NOISE_NET_RE = /(?:mmstat|alog|beacon|analytics|telemetry|doubleclick|googlesyndication|googletagmanager|sentry|hm\.baidu|cnzz|umeng|growingio|sensorsdata|log\.|track|report|heartbeat|ping|socket\.io|eventstream|eventsource)/i;
  const STALE_INFLIGHT_MS = 4000;
  let reqSeq = 0;
  const activeReqs = new Map();
  function isNoiseUrl(url) {
    return Boolean(url && NOISE_NET_RE.test(String(url)));
  }
  function activeInflightCount(now) {
    let n = 0;
    for (const [id, ts] of activeReqs.entries()) {
      if (now - ts > STALE_INFLIGHT_MS) activeReqs.delete(id);
      else n++;
    }
    return n;
  }
  const probe = {
    v: 5,
    console: [],
    errors: [],
    network: [],
    dialogs: [],
    dialogPolicy: null,
    inflight: 0,
    navSeq: 0,
    lastNavUrl: location.href,
    lastActivityAt: Date.now(),
    lastMutationAt: Date.now(),
    userEscAt: 0,
    getActiveInflight() {
      const n = activeInflightCount(Date.now());
      probe.inflight = n;
      return n;
    },
  };
  function pushRing(arr, item, max) {
    arr.push(item);
    if (arr.length > max) arr.splice(0, arr.length - max);
  }
  function fmtArg(a) {
    if (typeof a === 'string') return a.slice(0, 400);
    if (a instanceof Error) return (a.name + ': ' + a.message).slice(0, 400);
    try { return JSON.stringify(a).slice(0, 400); } catch (_) { return String(a).slice(0, 400); }
  }
  for (const level of ['error', 'warn', 'log']) {
    const orig = console[level];
    if (typeof orig === 'function') {
      console[level] = function(...args) {
        try {
          pushRing(probe.console, {
            level,
            text: args.map(fmtArg).join(' ').slice(0, 800),
            ts: Date.now(),
          }, MAX_LOGS);
        } catch (_) {}
        return orig.apply(this, args);
      };
    }
  }
  window.addEventListener('error', (ev) => {
    try {
      pushRing(probe.errors, {
        kind: 'error',
        message: String(ev.message || 'Script error').slice(0, 500),
        source: String(ev.filename || '').slice(0, 240),
        line: ev.lineno || 0,
        col: ev.colno || 0,
        ts: Date.now(),
      }, MAX_ERR);
    } catch (_) {}
  });
  window.addEventListener('unhandledrejection', (ev) => {
    try {
      const r = ev.reason;
      pushRing(probe.errors, {
        kind: 'unhandledrejection',
        message: (r instanceof Error ? (r.name + ': ' + r.message) : String(r)).slice(0, 500),
        ts: Date.now(),
      }, MAX_ERR);
    } catch (_) {}
  });
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = (init && init.method) || (input && input.method) || 'GET';
      const start = Date.now();
      const noise = isNoiseUrl(url);
      const id = ++reqSeq;
      if (!noise) {
        activeReqs.set(id, start);
        probe.inflight = activeReqs.size;
        probe.lastActivityAt = start;
      }
      return origFetch(input, init).then(
        (res) => {
          if (!noise) {
            activeReqs.delete(id);
            probe.inflight = activeReqs.size;
            probe.lastActivityAt = Date.now();
          }
          pushRing(probe.network, {
            type: 'fetch',
            method: String(method).toUpperCase(),
            url: String(url).slice(0, 500),
            status: res.status,
            ok: res.ok,
            durationMs: Date.now() - start,
            ts: start,
          }, MAX_NET);
          return res;
        },
        (err) => {
          if (!noise) {
            activeReqs.delete(id);
            probe.inflight = activeReqs.size;
            probe.lastActivityAt = Date.now();
          }
          pushRing(probe.network, {
            type: 'fetch',
            method: String(method).toUpperCase(),
            url: String(url).slice(0, 500),
            status: 0,
            ok: false,
            error: String(err && err.message || err).slice(0, 200),
            durationMs: Date.now() - start,
            ts: start,
          }, MAX_NET);
          throw err;
        }
      );
    };
  }
  if (typeof XMLHttpRequest === 'function') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__wiseNet = { method: String(method || 'GET').toUpperCase(), url: String(url || '').slice(0, 500) };
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(...args) {
      const meta = this.__wiseNet || { method: 'GET', url: '' };
      const start = Date.now();
      const noise = isNoiseUrl(meta.url);
      const id = ++reqSeq;
      if (!noise) {
        activeReqs.set(id, start);
        probe.inflight = activeReqs.size;
        probe.lastActivityAt = start;
      }
      let done = false;
      const finish = (failed) => {
        if (done) return;
        done = true;
        if (!noise) {
          activeReqs.delete(id);
          probe.inflight = activeReqs.size;
          probe.lastActivityAt = Date.now();
        }
        const st = Number(this.status || 0);
        pushRing(probe.network, {
          type: 'xhr',
          method: meta.method,
          url: meta.url,
          status: st,
          ok: !failed && st >= 200 && st < 400,
          durationMs: Date.now() - start,
          ts: start,
        }, MAX_NET);
      };
      this.addEventListener('loadend', () => finish(false));
      this.addEventListener('error', () => finish(true));
      this.addEventListener('abort', () => finish(true));
      return origSend.apply(this, args);
    };
  }
  const origAlert = window.alert && window.alert.bind(window);
  const origConfirm = window.confirm && window.confirm.bind(window);
  const origPrompt = window.prompt && window.prompt.bind(window);
  window.alert = function(msg) {
    pushRing(probe.dialogs, { type: 'alert', message: String(msg ?? '').slice(0, 400), handled: Boolean(probe.dialogPolicy), ts: Date.now() }, 50);
    if (probe.dialogPolicy) return undefined;
    return origAlert ? origAlert(msg) : undefined;
  };
  window.confirm = function(msg) {
    const pol = probe.dialogPolicy;
    pushRing(probe.dialogs, { type: 'confirm', message: String(msg ?? '').slice(0, 400), handled: Boolean(pol), result: pol ? pol.action === 'accept' : undefined, ts: Date.now() }, 50);
    if (pol) return pol.action === 'accept';
    return origConfirm ? origConfirm(msg) : false;
  };
  window.prompt = function(msg, defVal) {
    const pol = probe.dialogPolicy;
    const ret = pol ? (pol.action === 'accept' ? (pol.text !== undefined ? pol.text : (defVal || '')) : null) : undefined;
    pushRing(probe.dialogs, { type: 'prompt', message: String(msg ?? '').slice(0, 400), handled: Boolean(pol), result: ret, ts: Date.now() }, 50);
    if (pol) return ret;
    return origPrompt ? origPrompt(msg, defVal) : null;
  };
  try {
    const startMutObserver = () => {
      if (!document.documentElement || typeof MutationObserver !== 'function') return;
      // 仅观察结构性节点增删（childList），不观察 attributes，避免电商倒计时/轮播/悬浮样式导致 wait --idle 永不收敛。
      const mo = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          const t = rec.target;
          if (t && t.id && String(t.id).startsWith('__wise-auto-')) continue;
          let hasElChange = false;
          for (let j = 0; j < rec.addedNodes.length; j++) {
            const n = rec.addedNodes[j];
            if (n.nodeType === 1 && !(n.id && String(n.id).startsWith('__wise-auto-'))) {
              hasElChange = true;
              break;
            }
          }
          if (!hasElChange) {
            for (let j = 0; j < rec.removedNodes.length; j++) {
              const n = rec.removedNodes[j];
              if (n.nodeType === 1 && !(n.id && String(n.id).startsWith('__wise-auto-'))) {
                hasElChange = true;
                break;
              }
            }
          }
          if (hasElChange) {
            probe.lastMutationAt = Date.now();
            break;
          }
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) startMutObserver();
    else document.addEventListener('DOMContentLoaded', startMutObserver, { once: true });
  } catch (_) {}
  // 监听 SPA 路由跳转（pushState / replaceState / popstate / hashchange），确保连续操作精准感知客户端跳转
  try {
    const recordSpaNav = () => {
      probe.navSeq = (probe.navSeq || 0) + 1;
      probe.lastNavUrl = location.href;
      probe.lastActivityAt = Date.now();
    };
    const origPush = history && history.pushState && history.pushState.bind(history);
    const origReplace = history && history.replaceState && history.replaceState.bind(history);
    if (origPush) {
      history.pushState = function(...args) {
        const ret = origPush(...args);
        recordSpaNav();
        return ret;
      };
    }
    if (origReplace) {
      history.replaceState = function(...args) {
        const ret = origReplace(...args);
        recordSpaNav();
        return ret;
      };
    }
    window.addEventListener('popstate', recordSpaNav, true);
    window.addEventListener('hashchange', recordSpaNav, true);
  } catch (_) {}
  // 支持在子 WebView 焦点内按真实 Esc 键直接中止 AI 自动操作并接管控制权
  window.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape' && ev.isTrusted) {
      probe.userEscAt = Date.now();
      try { window.__wiseAuto && window.__wiseAuto.fx && window.__wiseAuto.fx.clear(); } catch (_) {}
    }
  }, true);
  window.__wiseProbe = probe;
})();
"##;

static GLOBAL_CANCEL_GENERATION: AtomicU64 = AtomicU64::new(0);

fn cancel_generations() -> &'static Mutex<HashMap<String, u64>> {
    static MAP: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_global_cancel_generation() -> u64 {
    GLOBAL_CANCEL_GENERATION.load(Ordering::Acquire)
}

pub(crate) fn bump_global_cancel_generation() -> u64 {
    GLOBAL_CANCEL_GENERATION
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1)
}

fn current_cancel_generation(label: &str) -> u64 {
    let label_gen = cancel_generations()
        .lock()
        .ok()
        .and_then(|m| m.get(label).copied())
        .unwrap_or(0);
    current_global_cancel_generation().wrapping_add(label_gen)
}

pub(crate) fn bump_cancel_generation(label: &str) -> u64 {
    let label_gen = if let Ok(mut m) = cancel_generations().lock() {
        let entry = m.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    } else {
        0
    };
    current_global_cancel_generation().wrapping_add(label_gen)
}

fn cancelled_error() -> CollabError {
    CollabError::new(codes::INVALID_STATE, "执行已取消")
}

fn tab_execution_locks() -> &'static Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>> {
    static MAP: OnceLock<Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn tab_execution_lock(label: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    if let Ok(mut map) = tab_execution_locks().lock() {
        return map
            .entry(label.to_string())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .clone();
    }
    std::sync::Arc::new(tokio::sync::Mutex::new(()))
}

pub(crate) fn cleanup_label_state(label: &str) {
    if let Ok(mut m) = cancel_generations().lock() {
        m.remove(label);
    }
    if let Ok(mut m) = runtime_injected_epochs().lock() {
        m.remove(label);
    }
    if let Ok(mut m) = tab_execution_locks().lock() {
        m.remove(label);
    }
}

/// 注入到子 webview 内的轻量级零依赖自动化运行时（幂等安装，Shadow DOM 隔离 FX 浮层）。
const WEB_AUTOMATION_RUNTIME_JS: &str = r##"
(() => {
  if (window.__wiseAuto && window.__wiseAuto.version === 16) return true;

  const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION'
  ]);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox',
    'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'slider', 'spinbutton', 'listbox', 'treeitem'
  ]);
  const SKIP_SUBTREE_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK', 'TITLE'
  ]);

  const state = {
    version: 1,
    refs: new Map(),
    refMeta: new Map(),
    lastSnapshotLines: null,
    lastSnapshotUrl: '',
    fxTimer: null,
    lastCursor: { x: 0, y: 0 },
  };

  function cleanText(s, maxLen = 140) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > maxLen ? t.slice(0, maxLen - 1) + '…' : t;
  }

  function ownerWin(el) {
    return (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
  }

  function getViewportRect(el, preRect) {
    if (!el || !el.getBoundingClientRect) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    const r = preRect || el.getBoundingClientRect();
    let offsetX = 0;
    let offsetY = 0;
    let curWin = ownerWin(el);
    let guard = 0;
    while (curWin && curWin !== window && guard < 8) {
      guard++;
      try {
        const frame = curWin.frameElement;
        if (!frame) break;
        const fr = frame.getBoundingClientRect();
        offsetX += fr.left;
        offsetY += fr.top;
        curWin = ownerWin(frame);
      } catch (_) {
        break;
      }
    }
    const left = r.left + offsetX;
    const top = r.top + offsetY;
    return {
      left,
      top,
      right: left + r.width,
      bottom: top + r.height,
      width: r.width,
      height: r.height,
    };
  }

  function isVisible(el, cachedStyle, cachedRect) {
    if (!el || el.nodeType !== 1) return false;
    const rect = cachedRect || el.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return false;
    const style = cachedStyle || ownerWin(el).getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    return true;
  }

  function inferRole(el) {
    const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'SUMMARY') return 'button';
    if (tag === 'OPTION') return 'option';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
      return 'heading';
    }
    if (tag === 'IMG') return 'img';
    return tag.toLowerCase();
  }

  function isNativeInteractive(el) {
    const tag = el.tagName;
    if (tag === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === 'A' && !el.hasAttribute('href') && !el.hasAttribute('onclick')) return false;
      return true;
    }
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute('onclick')) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && ti !== '' && parseInt(ti, 10) >= 0) return true;
    return false;
  }

  function hasInteractiveAncestor(el, emittedSet) {
    let p = el.parentElement;
    let depth = 0;
    while (p && depth < 6) {
      if (emittedSet && emittedSet.has(p)) return true;
      if (p.tagName === 'A' && p.hasAttribute('href')) return true;
      if (p.tagName === 'BUTTON') return true;
      p = p.parentElement;
      depth++;
    }
    return false;
  }

  function isInteractive(el, cachedStyle, cachedRect, emittedSet) {
    if (!el || el.nodeType !== 1) return false;
    if (isNativeInteractive(el)) return true;
    const win = ownerWin(el);
    const style = cachedStyle || win.getComputedStyle(el);
    if (style && style.cursor === 'pointer') {
      // 跳过从父元素继承 cursor:pointer 的内部包裹节点（电商商品卡片常见 5-10 层嵌套 div/span）
      if (hasInteractiveAncestor(el, emittedSet)) return false;
      const parent = el.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement) {
        const ps = win.getComputedStyle(parent);
        if (ps && ps.cursor === 'pointer') return false;
      }
      const txt = cleanText(el.textContent, 80);
      if (el.children.length <= 5 && txt.length > 0 && txt.length <= 80) return true;
      // 识别图标型工具栏按钮与自定义卡片（如富文本编辑器工具栏图标、封面卡片等）
      const hint = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-tooltip') || el.getAttribute('data-title');
      if (hint && hint.trim()) return true;
      if (el.children.length <= 3 && (el.querySelector('svg, img, i'))) {
        const r = cachedRect || el.getBoundingClientRect();
        if (r.width >= 12 && r.height >= 12 && r.width <= 360 && r.height <= 260) return true;
      }
    }
    return false;
  }

  function accessibleName(el) {
    const doc = el.ownerDocument || document;
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return cleanText(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => {
        const ref = doc.getElementById(id);
        return ref ? ref.textContent : '';
      }).filter(Boolean);
      if (parts.length) return cleanText(parts.join(' '));
    }
    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      try {
        const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent) return cleanText(lbl.textContent);
      } catch (_) {}
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      const parentLabel = el.closest && el.closest('label');
      if (parentLabel && parentLabel !== el) {
        const t = cleanText(parentLabel.textContent);
        if (t) return t;
      }
    }
    const ph = el.getAttribute('placeholder');
    if (ph && ph.trim()) return cleanText(ph);
    const alt = el.getAttribute('alt');
    if (alt && alt.trim()) return cleanText(alt);
    for (const attr of ['title', 'data-tooltip', 'data-title', 'data-label', 'data-original-title']) {
      const v = el.getAttribute(attr);
      if (v && v.trim()) return cleanText(v);
    }
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') {
        return cleanText(el.value || type);
      }
      return cleanText(el.name || type);
    }
    // 使用 textContent 替代 innerText，避免触发同步布局重排（大型电商页提速 10x+）
    const txt = cleanText(el.textContent || '');
    if (txt) return txt;
    const childImg = el.querySelector && el.querySelector('img[alt], svg[aria-label]');
    if (childImg) {
      return cleanText(childImg.getAttribute('alt') || childImg.getAttribute('aria-label') || '');
    }
    return '';
  }

  function buildCssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      try { return '#' + CSS.escape(el.id); } catch (_) {}
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) {
        try { parts.unshift('#' + CSS.escape(cur.id)); break; } catch (_) {}
      }
      const parent = cur.parentElement;
      if (parent) {
        let sameTagIdx = 1;
        let hasSibling = false;
        for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) {
          if (s.tagName === cur.tagName) { sameTagIdx++; hasSibling = true; }
        }
        if (!hasSibling) {
          for (let s = cur.nextElementSibling; s; s = s.nextElementSibling) {
            if (s.tagName === cur.tagName) { hasSibling = true; break; }
          }
        }
        if (hasSibling) {
          seg += ':nth-of-type(' + sameTagIdx + ')';
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function collectElements(root, out, maxScan = 5000) {
    if (!root || out.length >= maxScan) return;
    const filter = {
      acceptNode(node) {
        const tag = node.tagName;
        if (SKIP_SUBTREE_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;
        const id = node.id;
        if (id === '__wise-auto-fx-root' || id === '__wise-auto-som-root' || id === '__wise-auto-spotlight-root') {
          return NodeFilter.FILTER_REJECT;
        }
        if (node.hidden) return NodeFilter.FILTER_REJECT;
        const st = node.style;
        if (st && st.display === 'none') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    };
    const walker = (root.ownerDocument || document).createTreeWalker(root, NodeFilter.SHOW_ELEMENT, filter);
    let node = root.nodeType === 1 && filter.acceptNode(root) === NodeFilter.FILTER_ACCEPT ? root : walker.nextNode();
    while (node && out.length < maxScan) {
      out.push(node);
      if (node.shadowRoot) {
        collectElements(node.shadowRoot, out, maxScan);
      }
      if (node.tagName === 'IFRAME') {
        try {
          if (node.contentDocument && node.contentDocument.body) {
            collectElements(node.contentDocument.body, out, maxScan);
          }
        } catch (_) {}
      }
      node = walker.nextNode();
    }
  }

  function deepQuerySelector(selector, root = document) {
    try {
      const direct = root.querySelector(selector);
      if (direct) return direct;
    } catch (_) {
      return null;
    }
    const all = [];
    collectElements(root.body || root, all, 3000);
    for (const el of all) {
      if (el.shadowRoot) {
        try {
          const found = el.shadowRoot.querySelector(selector);
          if (found) return found;
        } catch (_) {}
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) {
            const found = el.contentDocument.querySelector(selector);
            if (found) return found;
          }
        } catch (_) {}
      }
    }
    return null;
  }

  function parseRefToken(target) {
    if (typeof target !== 'string') return null;
    const t = target.trim();
    const m = t.match(/^(?:ref=)?@(e\d+)$/i) || t.match(/^ref=(e\d+)$/i);
    return m ? '@' + m[1].toLowerCase() : null;
  }

  function resolveTarget(target) {
    if (!target || typeof target !== 'string') return null;
    const trimmed = target.trim();
    const refKey = parseRefToken(trimmed);
    if (refKey) {
      const el = state.refs.get(refKey);
      if (el && el.isConnected) return el;
      const meta = state.refMeta.get(refKey);
      if (meta) {
        // 1) data-testid / data-test 精准自愈
        if (meta.testId) {
          try {
            const esc = CSS.escape(meta.testId);
            const byTestId = deepQuerySelector('[data-testid="' + esc + '"], [data-test="' + esc + '"]');
            if (byTestId && isVisible(byTestId)) {
              state.refs.set(refKey, byTestId);
              return byTestId;
            }
          } catch (_) {}
        }
        // 2) cssPath 校验角色/名称自愈
        if (meta.cssPath) {
          const fallback = deepQuerySelector(meta.cssPath);
          if (fallback && (!meta.role || inferRole(fallback) === meta.role || accessibleName(fallback) === meta.name)) {
            state.refs.set(refKey, fallback);
            return fallback;
          }
        }
        // 3) 语义自愈（SPA 重渲染后按 role + accessibleName 重新定位）
        if (meta.name) {
          const all = [];
          collectElements(document.body, all, 3500);
          for (const cand of all) {
            if (!isVisible(cand)) continue;
            if (meta.role && inferRole(cand) !== meta.role) continue;
            if (accessibleName(cand) === meta.name) {
              state.refs.set(refKey, cand);
              return cand;
            }
          }
        }
      }
      return null;
    }
    // 模态弹窗/视口加权：优先命中顶层弹窗与当前视口内元素，避免误点底层背景同名按钮
    function priorityBonus(el) {
      let bonus = 0;
      const r = el.getBoundingClientRect();
      if (r.bottom >= 0 && r.top <= window.innerHeight && r.right >= 0 && r.left <= window.innerWidth) {
        bonus -= 3;
      }
      if (el.closest && el.closest('[role="dialog"], [aria-modal="true"], .ant-modal, .weui-desktop-dialog, .el-dialog, dialog[open]')) {
        bonus -= 6;
      }
      return bonus;
    }
    function matchesTokens(hay, needle) {
      if (hay.includes(needle)) return true;
      const parts = needle.split(/\s+/).filter(Boolean);
      return parts.length > 1 && parts.every(p => hay.includes(p));
    }
    if (/^placeholder[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^placeholder[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = [];
      collectElements(document.body, all, 3500);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        const ph = (el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '').trim().toLowerCase();
        if (!ph || !matchesTokens(ph, needle)) continue;
        if (!isVisible(el)) continue;
        const score = (ph === needle ? 0 : 10) + priorityBonus(el) + ph.length / 1000;
        if (score < bestScore) { bestScore = score; best = el; }
      }
      return best;
    }
    if (/^label[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^label[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = [];
      collectElements(document.body, all, 3500);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT' && !el.isContentEditable) continue;
        if (!isVisible(el)) continue;
        const name = accessibleName(el).toLowerCase();
        if (!name || !matchesTokens(name, needle)) continue;
        const score = (name === needle ? 0 : 10) + priorityBonus(el) + name.length / 1000;
        if (score < bestScore) { bestScore = score; best = el; }
      }
      return best;
    }
    if (/^aria[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^aria[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = [];
      collectElements(document.body, all, 3500);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        const hay = (
          (el.getAttribute('aria-label') || '') + ' ' +
          (el.getAttribute('title') || '') + ' ' +
          (el.getAttribute('data-tooltip') || '') + ' ' +
          (el.getAttribute('data-title') || '')
        ).trim().toLowerCase();
        if (!hay || !matchesTokens(hay, needle)) continue;
        if (!isVisible(el)) continue;
        const score = (hay === needle ? 0 : 10) + priorityBonus(el) + hay.length / 1000;
        if (score < bestScore) { bestScore = score; best = el; }
      }
      return best;
    }
    if (/^role[=:]/i.test(trimmed)) {
      const spec = trimmed.replace(/^role[=:]/i, '').trim();
      const colonIdx = spec.indexOf(':');
      const wantRole = (colonIdx >= 0 ? spec.slice(0, colonIdx) : spec).trim().toLowerCase();
      const wantName = (colonIdx >= 0 ? spec.slice(colonIdx + 1) : '').trim().toLowerCase();
      if (!wantRole) return null;
      const all = [];
      collectElements(document.body, all, 3500);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        if (inferRole(el) !== wantRole) continue;
        if (!isVisible(el)) continue;
        const name = accessibleName(el).toLowerCase();
        if (wantName && !matchesTokens(name, wantName)) continue;
        const score = (wantName && name === wantName ? 0 : 10) + priorityBonus(el) + name.length / 1000;
        if (score < bestScore) { bestScore = score; best = el; }
      }
      return best;
    }
    if (/^text[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^text[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = [];
      collectElements(document.body, all, 3500);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        if (!isVisible(el)) continue;
        const name = accessibleName(el).toLowerCase();
        if (!name || !matchesTokens(name, needle)) continue;
        const score = (name === needle ? 0 : 10) + (isInteractive(el) ? 0 : 5) + priorityBonus(el) + name.length / 1000;
        if (score < bestScore) {
          bestScore = score;
          best = el;
        }
      }
      return best;
    }
    const css = trimmed.replace(/^css=/i, '');
    return deepQuerySelector(css);
  }

  // --- Antigravity-grade Visual FX (Shadow DOM isolated: smooth SVG AI cursor + indigo aura/ripple + floating dark action pill + target outline) ---
  function ensureFxRoot() {
    let host = document.getElementById('__wise-auto-fx-root');
    if (host && host.shadowRoot) {
      if (host.dataset.wiseFxV === '3') return host.shadowRoot;
      host.remove();
    }
    host = document.createElement('div');
    host.id = '__wise-auto-fx-root';
    host.dataset.wiseFxV = '3';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .frame {
          position: fixed;
          inset: 0;
          box-sizing: border-box;
          border: 2px solid rgba(79, 70, 229, 0.55);
          box-shadow: inset 0 0 18px rgba(99, 102, 241, 0.16);
          opacity: 0;
          transition: opacity 220ms ease;
          pointer-events: none;
        }
        .frame.show { opacity: 1; }
        .halo {
          position: fixed;
          box-sizing: border-box;
          border: 2px solid rgba(79, 70, 229, 0.85);
          background: rgba(99, 102, 241, 0.05);
          border-radius: 6px;
          box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.16);
          transition: left 180ms cubic-bezier(0.22, 1, 0.36, 1), top 180ms cubic-bezier(0.22, 1, 0.36, 1), width 180ms cubic-bezier(0.22, 1, 0.36, 1), height 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 240ms ease;
          opacity: 0;
          pointer-events: none;
        }
        .halo.show { opacity: 1; }
        .cursor-wrap {
          position: fixed;
          left: 0;
          top: 0;
          transform: translate3d(-120px, -120px, 0);
          transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
          opacity: 0;
          pointer-events: none;
          will-change: transform, opacity;
        }
        .cursor-wrap.show { opacity: 1; }
        .aura {
          position: absolute;
          left: -22px;
          top: -22px;
          width: 44px;
          height: 44px;
          border-radius: 999px;
          background: radial-gradient(circle, rgba(99, 102, 241, 0.28) 0%, rgba(99, 102, 241, 0.08) 55%, rgba(99, 102, 241, 0) 75%);
          border: 1.5px solid rgba(99, 102, 241, 0.42);
          box-sizing: border-box;
          pointer-events: none;
        }
        .pointer {
          position: absolute;
          left: -2px;
          top: -2px;
          width: 22px;
          height: 22px;
          filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.32));
          pointer-events: none;
        }
        .pill {
          position: absolute;
          left: 16px;
          top: 12px;
          max-width: 240px;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(20, 20, 24, 0.90);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          color: #f8fafc;
          font: 500 11px/15px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          box-shadow: 0 4px 14px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.12);
          opacity: 0;
          transition: opacity 160ms ease;
          pointer-events: none;
        }
        .pill.show { opacity: 1; }
        .pill.flip-x { left: auto; right: 16px; }
        .pill.flip-y { top: auto; bottom: 16px; }
        .ripple {
          position: fixed;
          width: 34px;
          height: 34px;
          margin-left: -17px;
          margin-top: -17px;
          border-radius: 999px;
          border: 2px solid rgba(79, 70, 229, 0.85);
          background: rgba(99, 102, 241, 0.14);
          opacity: 0;
          pointer-events: none;
        }
        .ripple.pop {
          animation: wiseRipple 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        @keyframes wiseRipple {
          0% { transform: scale(0.35); opacity: 0.95; }
          100% { transform: scale(2.1); opacity: 0; }
        }
      </style>
      <div class="frame"></div>
      <div class="halo"></div>
      <div class="ripple"></div>
      <div class="cursor-wrap">
        <div class="aura"></div>
        <svg class="pointer" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M4.5 3.5L19.5 11.2L12.6 13.1L9.8 19.8L4.5 3.5Z" fill="#111827" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
        <div class="pill"></div>
      </div>
    `;
    (document.documentElement || document.body).appendChild(host);
    return shadow;
  }

  const fx = {
    highlight(el, x, y, withRipple = false, label = '') {
      try {
        const shadow = ensureFxRoot();
        const frame = shadow.querySelector('.frame');
        const halo = shadow.querySelector('.halo');
        const ripple = shadow.querySelector('.ripple');
        const cursorWrap = shadow.querySelector('.cursor-wrap');
        const pill = shadow.querySelector('.pill');
        if (frame) frame.classList.add('show');
        if (el) {
          const r = getViewportRect(el);
          const pad = 3;
          const left = Math.max(0, r.left - pad);
          const top = Math.max(0, r.top - pad);
          const right = Math.min(window.innerWidth, r.right + pad);
          const bottom = Math.min(window.innerHeight, r.bottom + pad);
          halo.style.left = left + 'px';
          halo.style.top = top + 'px';
          halo.style.width = Math.max(8, right - left) + 'px';
          halo.style.height = Math.max(8, bottom - top) + 'px';
          halo.classList.add('show');
          if (x === undefined || y === undefined) {
            x = r.left + r.width / 2;
            y = r.top + r.height / 2;
          }
        } else {
          halo.classList.remove('show');
        }
        if (typeof x === 'number' && typeof y === 'number') {
          const cx = Math.max(4, Math.min(window.innerWidth - 4, x));
          const cy = Math.max(4, Math.min(window.innerHeight - 4, y));
          const isFirstMove = state.lastCursor.x === 0 && state.lastCursor.y === 0;
          state.lastCursor = { x: cx, y: cy };
          if (cursorWrap) {
            if (isFirstMove) {
              // 首次出现从目标下方微滑入场，避免从 (-120, -120) 屏幕外突兀飞入
              cursorWrap.style.transition = 'none';
              cursorWrap.style.transform = 'translate3d(' + Math.round(cx) + 'px,' + Math.round(cy + 14) + 'px,0)';
              void cursorWrap.offsetWidth;
              cursorWrap.style.transition = '';
            }
            cursorWrap.style.transform = 'translate3d(' + Math.round(cx) + 'px,' + Math.round(cy) + 'px,0)';
            cursorWrap.classList.add('show');
          }
          if (pill) {
            const text = cleanText(label, 52);
            if (text) {
              pill.textContent = text;
              pill.classList.toggle('flip-x', cx > window.innerWidth - 260);
              pill.classList.toggle('flip-y', cy > window.innerHeight - 56);
              pill.classList.add('show');
            } else {
              pill.classList.remove('show');
            }
          }
          if (withRipple && ripple) {
            ripple.style.left = cx + 'px';
            ripple.style.top = cy + 'px';
            ripple.classList.remove('pop');
            void ripple.offsetWidth;
            ripple.classList.add('pop');
          }
        }
        clearTimeout(state.fxTimer);
        state.fxTimer = setTimeout(() => {
          halo.classList.remove('show');
          if (frame) frame.classList.remove('show');
          if (cursorWrap) cursorWrap.classList.remove('show');
          if (pill) pill.classList.remove('show');
        }, 1800);
      } catch (_) {}
    },
    clear() {
      try {
        clearTimeout(state.fxTimer);
        const host = document.getElementById('__wise-auto-fx-root');
        if (host && host.shadowRoot) {
          for (const sel of ['.halo', '.frame', '.cursor-wrap', '.pill']) {
            const node = host.shadowRoot.querySelector(sel);
            if (node) node.classList.remove('show');
          }
        }
        const spot = document.getElementById('__wise-auto-spotlight-root');
        if (spot) spot.remove();
      } catch (_) {}
    },
    pulse() {
      try {
        const shadow = ensureFxRoot();
        const frame = shadow.querySelector('.frame');
        if (frame) frame.classList.add('show');
        clearTimeout(state.fxTimer);
        state.fxTimer = setTimeout(() => {
          if (frame) frame.classList.remove('show');
        }, 900);
      } catch (_) {}
    },
    hide() {
      const host = document.getElementById('__wise-auto-fx-root');
      if (host) host.style.display = 'none';
    },
    show() {
      const host = document.getElementById('__wise-auto-fx-root');
      if (host) host.style.display = '';
    }
  };

  function enrichCardName(el, baseName) {
    if (baseName && baseName.length >= 28) return baseName;
    if (el.tagName !== 'A' && !el.hasAttribute('href')) return baseName;
    // 电商/信息流卡片中图片链接常不含价格/标题，向上查找紧凑卡片容器补齐文本（零截图选品关键）
    let p = el.parentElement;
    let depth = 0;
    while (p && p !== document.body && depth < 3) {
      const r = p.getBoundingClientRect();
      if (r.width >= 120 && r.width <= 620 && r.height >= 60 && r.height <= 520) {
        const txt = cleanText(p.textContent || '', 150);
        if (txt.length > (baseName ? baseName.length + 6 : 8)) {
          return txt;
        }
      }
      p = p.parentElement;
      depth++;
    }
    return baseName;
  }

  function buildPageExcerpt(maxChars = 750) {
    const mainRoot = document.querySelector('main, article, [role="main"]') || document.body;
    if (!mainRoot) return '';
    const SKIP_EX = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'NAV', 'HEADER', 'FOOTER', 'ASIDE']);
    const parts = [];
    const seen = new Set();
    let total = 0;
    const walker = document.createTreeWalker(mainRoot, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (SKIP_EX.has(node.tagName) || node.hidden) return NodeFilter.FILTER_REJECT;
        if (node.id && String(node.id).startsWith('__wise-auto-')) return NodeFilter.FILTER_REJECT;
        if (node.style && node.style.display === 'none') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node = walker.nextNode();
    let scanned = 0;
    while (node && total < maxChars && scanned < 1200) {
      scanned++;
      const tag = node.tagName;
      const isHeading = /^H[1-3]$/.test(tag);
      const isLeafBlock = (tag === 'P' || tag === 'LI' || tag === 'SPAN' || tag === 'DIV') && node.children.length === 0;
      if (isHeading || isLeafBlock) {
        const t = cleanText(node.textContent || '', 180);
        if (t.length >= 2 && !seen.has(t)) {
          const r = node.getBoundingClientRect();
          if (r.width > 1 && r.height > 1) {
            seen.add(t);
            const prefix = isHeading ? '# ' : '';
            const seg = prefix + t;
            parts.push(seg);
            total += seg.length + 1;
          }
        }
      }
      node = walker.nextNode();
    }
    const joined = parts.join('\n');
    return joined.length > maxChars ? joined.slice(0, maxChars - 1) + '…' : joined;
  }

  function snapshot(opts = {}) {
    const interactiveOnly = opts.interactive !== false;
    const viewportOnly = opts.viewport === true || opts.viewportOnly === true;
    const withSummary = opts.summary === true;
    const filter = (opts.filter || '').trim().toLowerCase();
    const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : 300;
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 32000;
    const root = opts.selector ? deepQuerySelector(opts.selector) : document.body;
    if (!root) {
      return { ok: false, error: '找不到指定作用域元素: ' + opts.selector };
    }

    const all = [];
    collectElements(root, all, 5000);

    state.refs.clear();
    state.refMeta.clear();

    const lines = [];
    const items = [];
    const emittedInteractive = new WeakSet();
    let refSeq = 0;
    let totalChars = 0;
    let truncated = false;
    let fileInputs = 0;
    const richTextEditors = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const el of all) {
      if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file') {
        fileInputs++;
      }
      if (items.length >= maxNodes) { truncated = true; continue; }

      // 先取 rect：零尺寸或视口外直接跳过，避免无意义的 getComputedStyle 调用
      const rawRect = el.getBoundingClientRect();
      if (rawRect.width <= 0.5 || rawRect.height <= 0.5) continue;
      const inMainWin = ownerWin(el) === window;
      if (viewportOnly && inMainWin && (rawRect.bottom < 0 || rawRect.top > vh || rawRect.right < 0 || rawRect.left > vw)) {
        continue;
      }

      const style = ownerWin(el).getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }

      const interactive = isInteractive(el, style, rawRect, emittedInteractive);
      if (interactiveOnly && !interactive) continue;

      const rect = inMainWin ? rawRect : getViewportRect(el, rawRect);
      if (viewportOnly && !inMainWin && (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw)) {
        continue;
      }

      const role = inferRole(el);
      let name = accessibleName(el);
      if (interactive) {
        name = enrichCardName(el, name);
      }
      const val = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')
        ? cleanText(el.value, 80)
        : '';

      if (!interactive && !name) continue;
      // 跳过无文本、无 placeholder、无价值的纯空链接包裹（减少噪声）
      if (interactive && el.tagName === 'A' && !name && !val) continue;
      if (filter) {
        const hay = (role + ' ' + name + ' ' + val).toLowerCase();
        if (!hay.includes(filter)) continue;
      }

      let ref = null;
      if (interactive) {
        emittedInteractive.add(el);
        refSeq += 1;
        ref = '@e' + refSeq;
        state.refs.set(ref, el);
        state.refMeta.set(ref, {
          ref,
          role,
          name,
          tag: el.tagName.toLowerCase(),
          testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || '',
          cssPath: buildCssPath(el),
          rect: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        });
      }

      const flags = [];
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
      if (el.checked || el.getAttribute('aria-checked') === 'true') flags.push('checked');
      if (el.getAttribute('aria-selected') === 'true') flags.push('selected');
      if (el.getAttribute('aria-expanded') === 'true') flags.push('expanded');
      if (el.required) flags.push('required');
      if (ownerWin(el) !== window) flags.push('in-iframe');
      if ((el.ownerDocument || document).activeElement === el) flags.push('focused');
      if (el.isContentEditable && ref) {
        const cls = String(el.className || '');
        const engine = /ProseMirror/i.test(cls)
          ? 'ProseMirror'
          : /ql-editor/i.test(cls)
            ? 'Quill'
            : /ueditor|view/i.test(cls) || ownerWin(el) !== window
              ? 'RichHTML'
              : 'contenteditable';
        flags.push('richtext:html');
        if (richTextEditors.length < 4) {
          richTextEditors.push({ ref, name, engine });
        }
      }

      let line = (ref ? ref + ' ' : '') + '[' + role + ']';
      if (name) line += ' ' + JSON.stringify(name);
      if (val && val !== name) line += ' value=' + JSON.stringify(val);
      if (opts.includeHrefs === true && el.tagName === 'A' && el.getAttribute('href')) {
        line += ' href=' + JSON.stringify(cleanHref(el.getAttribute('href')));
      }
      if (flags.length) line += ' (' + flags.join(', ') + ')';

      if (totalChars + line.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      lines.push(line);
      totalChars += line.length + 1;
      items.push({ ref, role, name, value: val || undefined, flags: flags.length ? flags : undefined });
    }

    let outputText = lines.join('\n');
    let diffStats = null;
    if (opts.diff && Array.isArray(state.lastSnapshotLines) && state.lastSnapshotUrl === location.href) {
      const prevSet = new Set(state.lastSnapshotLines);
      const nextSet = new Set(lines);
      const diffLines = [];
      let added = 0, removed = 0;
      for (const l of state.lastSnapshotLines) {
        if (!nextSet.has(l)) { diffLines.push('- ' + l); removed++; }
      }
      for (const l of lines) {
        if (!prevSet.has(l)) { diffLines.push('+ ' + l); added++; }
      }
      outputText = diffLines.length ? diffLines.join('\n') : '(无变化)';
      diffStats = { added, removed, unchanged: lines.length - added };
    }
    state.lastSnapshotLines = lines;
    state.lastSnapshotUrl = location.href;

    const docEl = document.documentElement;
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      count: items.length,
      refCount: refSeq,
      fileInputs,
      viewportOnly,
      truncated,
      diff: diffStats,
      scroll: {
        y: Math.round(window.scrollY),
        height: docEl ? docEl.scrollHeight : 0,
        clientHeight: vh,
      },
      ...(richTextEditors.length ? { richTextEditors } : {}),
      ...(withSummary ? { excerpt: buildPageExcerpt(opts.excerptChars || 750) } : {}),
      tree: outputText,
    };
  }

  function som(arg) {
    const opts = (arg && typeof arg === 'object') ? arg : { show: Boolean(arg) };
    const show = opts.show !== false;
    const existing = document.getElementById('__wise-auto-som-root');
    if (!show) {
      if (existing) existing.remove();
      if (opts.showFx) fx.show();
      return { ok: true, visible: false };
    }
    if (opts.hideFx) fx.hide();
    // 始终使用当前视口的干净快照，确保 SoM 角标与可见元素 100% 对齐且速度极快
    if (state.refs.size === 0 || opts.refresh !== false) {
      snapshot({ interactive: true, viewport: true, maxNodes: 160, maxChars: 16000 });
    }
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = '__wise-auto-som-root';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .box { position:fixed; box-sizing:border-box; border:2px solid #dc3522; border-radius:3px; background:transparent; pointer-events:none; }
      .tag {
        position:fixed; background:#dc3522; color:#fff;
        font:700 10px/14px -apple-system,BlinkMacSystemFont,monospace;
        padding:0 4px; border-radius:3px; box-shadow:0 1px 3px rgba(0,0,0,.3);
        pointer-events:none; white-space:nowrap;
      }
    `;
    shadow.appendChild(style);
    const frag = document.createDocumentFragment();
    let count = 0;
    const visibleLines = [];
    const vw = window.innerWidth, vh = window.innerHeight;
    for (const [ref, el] of state.refs.entries()) {
      if (!el || !el.isConnected) continue;
      const rawRect = el.getBoundingClientRect();
      if (rawRect.width <= 0.5 || rawRect.height <= 0.5) continue;
      const r = ownerWin(el) === window ? rawRect : getViewportRect(el, rawRect);
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      const box = document.createElement('div');
      box.className = 'box';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
      const tag = document.createElement('div');
      tag.className = 'tag';
      tag.textContent = ref;
      tag.style.left = Math.max(0, r.left) + 'px';
      tag.style.top = (r.top >= 16 ? r.top - 15 : Math.max(0, r.top + 2)) + 'px';
      frag.appendChild(box);
      frag.appendChild(tag);
      count++;
      const meta = state.refMeta.get(ref);
      if (meta && visibleLines.length < 120) {
        let ln = ref + ' [' + meta.role + ']';
        if (meta.name) ln += ' ' + JSON.stringify(meta.name);
        if (opts.includeHrefs === true && el.tagName === 'A' && el.getAttribute('href')) {
          ln += ' href=' + JSON.stringify(cleanHref(el.getAttribute('href')));
        }
        visibleLines.push(ln);
      }
    }
    shadow.appendChild(frag);
    (document.documentElement || document.body).appendChild(host);
    return {
      ok: true,
      visible: true,
      count,
      url: location.href,
      title: document.title || '',
      tree: visibleLines.join('\n'),
    };
  }

  function ensureInView(el) {
    if (!el || !el.scrollIntoView) return;
    const r = getViewportRect(el);
    const inView = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
    if (!inView) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
  }

  function click(opts = {}) {
    let el = null;
    let x = opts.x;
    let y = opts.y;
    let localX = x;
    let localY = y;
    let isCrossOriginIframe = false;
    if (opts.target) {
      el = resolveTarget(opts.target);
      if (!el) return { ok: false, notFound: true, error: '未找到目标元素: ' + opts.target };
      // 若命中的是按钮/链接内部的非交互 <span>/<img>，精准提升到最近的可点击祖先元素
      if (!isNativeInteractive(el) && el.closest) {
        const clickable = el.closest('a[href], button, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label, [onclick]');
        if (clickable && isVisible(clickable)) {
          const cr = clickable.getBoundingClientRect();
          if (cr.width <= 720 && cr.height <= 420) el = clickable;
        }
      }
      // 若按钮/控件瞬时处于 disabled 状态（如表单校验/提交中），返回 notFound 触发自动等待直至可用（force=true 可跳过）
      if (!opts.force && (el.disabled === true || el.getAttribute('aria-disabled') === 'true')) {
        return { ok: false, notFound: true, disabled: true, error: '目标元素当前不可用(disabled): ' + opts.target };
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (!el.contentDocument) isCrossOriginIframe = true;
        } catch (_) {
          isCrossOriginIframe = true;
        }
      }
      ensureInView(el);
      const vr = getViewportRect(el);
      const lr = el.getBoundingClientRect();
      x = vr.left + vr.width / 2;
      y = vr.top + vr.height / 2;
      localX = lr.left + lr.width / 2;
      localY = lr.top + lr.height / 2;
    } else if (typeof x === 'number' && typeof y === 'number') {
      el = document.elementFromPoint(x, y);
      if (el && el.tagName === 'IFRAME') {
        try {
          const fr = el.getBoundingClientRect();
          const idoc = el.contentDocument;
          if (!idoc) {
            isCrossOriginIframe = true;
          } else {
            const inner = idoc.elementFromPoint(x - fr.left, y - fr.top);
            if (inner) {
              el = inner;
              localX = x - fr.left;
              localY = y - fr.top;
            }
          }
        } catch (_) {
          isCrossOriginIframe = true;
        }
      }
      if (!el) {
        if (opts.dryRun) {
          fx.highlight(null, x, y, true, (opts.double ? '原生双击 · ' : opts.right ? '原生右键 · ' : '原生点击 · ') + '(' + Math.round(x) + ',' + Math.round(y) + ')');
          return {
            ok: true,
            target: '(' + Math.round(x) + ',' + Math.round(y) + ')',
            x: Math.round(x * 10) / 10,
            y: Math.round(y * 10) / 10,
            url: location.href,
          };
        }
        return { ok: false, error: '坐标处无元素: (' + x + ', ' + y + ')' };
      }
    } else {
      return { ok: false, error: 'click 需要 target 或 x/y 坐标' };
    }

    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (win !== window) {
      try { win.focus(); } catch (_) {}
    }
    let obscuredBy = null;
    try {
      const hit = doc.elementFromPoint(localX, localY);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        // 被吸顶/吸底栏遮挡时，精准滚到视口 45% 黄金位置再复查
        const curRect = el.getBoundingClientRect();
        const deltaY = curRect.top - (win.innerHeight * 0.45);
        win.scrollBy({ top: deltaY, behavior: 'instant' });
        const vr2 = getViewportRect(el);
        const lr2 = el.getBoundingClientRect();
        x = vr2.left + vr2.width / 2;
        y = vr2.top + vr2.height / 2;
        localX = lr2.left + lr2.width / 2;
        localY = lr2.top + lr2.height / 2;
        const hit2 = doc.elementFromPoint(localX, localY);
        if (hit2 && hit2 !== el && !el.contains(hit2) && !hit2.contains(el)) {
          obscuredBy = buildCssPath(hit2) || hit2.tagName.toLowerCase();
        }
      }
    } catch (_) {}

    const clickLabel = accessibleName(el) || opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')');
    const actionPrefix = (opts.dryRun || isCrossOriginIframe)
      ? (opts.double ? '原生双击 · ' : opts.right ? '原生右键 · ' : '原生点击 · ')
      : (opts.double ? '双击 · ' : opts.right ? '右键 · ' : '点击 · ');
    fx.highlight(el, x, y, true, actionPrefix + clickLabel);

    const anchor = el.tagName === 'A' ? el : (el.closest && el.closest('a[href]'));
    const anchorTarget = anchor ? String(anchor.getAttribute('target') || '').trim().toLowerCase() : '';
    const formTarget = el.closest && el.closest('form')
      ? String(el.closest('form').getAttribute('target') || '').trim().toLowerCase()
      : '';
    const mayOpenNewTab = anchorTarget === '_blank' || formTarget === '_blank';
    const href = anchor && anchor.getAttribute('href') ? resolveAbsUrl(anchor.getAttribute('href')) : '';

    // dryRun（--native 模式）或跨域 iframe 时不派发合成 JS 点击，交由宿主原生 AppKit NSEvent 点击（isTrusted=true）
    if (opts.dryRun || isCrossOriginIframe) {
      return {
        ok: true,
        target: opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')'),
        tag: el.tagName.toLowerCase(),
        name: accessibleName(el),
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        url: location.href,
        ...(href ? { href } : {}),
        ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
        ...(obscuredBy ? { obscuredBy } : {}),
        ...(isCrossOriginIframe ? { crossOriginIframe: true } : {}),
      };
    }

    const button = opts.right ? 2 : 0;
    const buttons = opts.right ? 2 : 1;
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: win,
      clientX: localX,
      clientY: localY,
      screenX: localX,
      screenY: localY,
      button,
      buttons,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };

    try { el.dispatchEvent(new win.PointerEvent('pointerover', common)); } catch (_) {}
    try { el.dispatchEvent(new win.MouseEvent('mouseover', common)); } catch (_) {}
    try { el.dispatchEvent(new win.PointerEvent('pointerdown', common)); } catch (_) {}
    try { el.dispatchEvent(new win.MouseEvent('mousedown', common)); } catch (_) {}
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    try { el.dispatchEvent(new win.PointerEvent('pointerup', { ...common, buttons: 0 })); } catch (_) {}
    try { el.dispatchEvent(new win.MouseEvent('mouseup', { ...common, buttons: 0 })); } catch (_) {}

    if (opts.right) {
      el.dispatchEvent(new win.MouseEvent('contextmenu', common));
    } else if (opts.double) {
      el.click();
      el.click();
      el.dispatchEvent(new win.MouseEvent('dblclick', { ...common, detail: 2 }));
    } else {
      el.click();
    }

    return {
      ok: true,
      target: opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')'),
      tag: el.tagName.toLowerCase(),
      name: accessibleName(el),
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      url: location.href,
      ...(href ? { href } : {}),
      ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
      ...(obscuredBy ? { obscuredBy } : {}),
    };
  }

  function setNativeValue(el, value) {
    const prev = el.value;
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
    // 关键：重置 React 16-19 内部 _valueTracker，确保受控组件合成 onChange 100% 触发
    try {
      const tracker = el._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue(prev);
      }
    } catch (_) {}
  }

  function dispatchKey(el, key, opts = {}) {
    const win = ownerWin(el);
    const init = {
      key,
      code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
      keyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0,
      which: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0,
      bubbles: true,
      cancelable: true,
      ctrlKey: Boolean(opts.ctrl),
      metaKey: Boolean(opts.meta),
      altKey: Boolean(opts.alt),
      shiftKey: Boolean(opts.shift),
    };
    const kdPrevented = !el.dispatchEvent(new win.KeyboardEvent('keydown', init));
    const kpPrevented = !el.dispatchEvent(new win.KeyboardEvent('keypress', init));
    el.dispatchEvent(new win.KeyboardEvent('keyup', init));
    return kdPrevented || kpPrevented;
  }

  function fill(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, notFound: true, error: '未找到输入框元素: ' + opts.target };
    ensureInView(el);
    const r = getViewportRect(el);
    const previewVal = cleanText(String(opts.value ?? ''), 28);
    fx.highlight(el, r.left + r.width / 2, r.top + r.height / 2, false, (opts.append ? '输入 · ' : '填写 · ') + (previewVal || accessibleName(el) || opts.target));

    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (win !== window) {
      try { win.focus(); } catch (_) {}
    }
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    const value = String(opts.value ?? '');
    const append = opts.append === true;
    const asHtml = opts.html === true;
    const inputType = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';

    if (inputType === 'checkbox' || inputType === 'radio') {
      const wantChecked = /^(true|1|yes|on|checked)$/i.test(value.trim());
      if (Boolean(el.checked) !== wantChecked) {
        el.click();
      }
      return {
        ok: true,
        target: opts.target,
        tag: 'input',
        type: inputType,
        checked: Boolean(el.checked),
      };
    }

    if (el.isContentEditable) {
      // 兼容公众号 ProseMirror / UEditor / TipTap / Lexical / Slate 等富文本编辑器：
      // 写入富文本 HTML 时优先走 ClipboardEvent('paste')（ProseMirror 等原生解析器完整保留内联字号/颜色/卡片样式），
      // 若编辑器未接管 paste 再自动回退 execCommand('insertHTML') 与 innerHTML。
      let applied = false;
      try {
        const sel = win.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          if (append) range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (_) {}
      if (asHtml && typeof win.DataTransfer === 'function') {
        try {
          const dt = new win.DataTransfer();
          dt.setData('text/html', value);
          const tmp = doc.createElement('div');
          tmp.innerHTML = value;
          dt.setData('text/plain', tmp.textContent || value);
          const ev = new win.ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
          applied = !el.dispatchEvent(ev);
        } catch (_) {}
      }
      if (!applied) {
        try {
          applied = doc.execCommand(asHtml ? 'insertHTML' : 'insertText', false, value);
        } catch (_) {}
      }
      if (!applied) {
        if (asHtml) {
          el.innerHTML = append ? (el.innerHTML || '') + value : value;
        } else {
          const next = append ? (el.textContent || '') + value : value;
          el.textContent = next;
        }
        el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
    } else {
      const next = append ? String(el.value || '') + value : value;
      setNativeValue(el, next);
      el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
    }

    let mayOpenNewTab = false;
    if (opts.enter) {
      const beforeHref = location.href;
      const form = el.closest && el.closest('form');
      mayOpenNewTab = Boolean(form && String(form.getAttribute('target') || '').trim().toLowerCase() === '_blank');
      const prevented = dispatchKey(el, 'Enter');
      // 仅当站点 JS 未拦截 Enter 键且地址未变化时，才兜底提交 form 或点击邻近搜索按钮，防止重复提交或无响应
      if (!prevented && location.href === beforeHref) {
        if (form) {
          if (typeof form.requestSubmit === 'function') {
            try { form.requestSubmit(); } catch (_) {}
          } else {
            form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
          }
        } else {
          // 无 <form> 的现代搜索框（React/Vue）：在父容器 2 层内查找搜索/提交按钮点击
          let p = el.parentElement;
          for (let d = 0; p && d < 2; d++, p = p.parentElement) {
            const btns = p.querySelectorAll('button, [role="button"], a[class*="search"], [class*="search-btn"], [class*="searchBtn"]');
            let matchedBtn = null;
            for (const b of btns) {
              if (!isVisible(b) || b === el) continue;
              const txt = cleanText(b.textContent || b.getAttribute('aria-label') || '', 20).toLowerCase();
              const cls = String(b.className || '').toLowerCase();
              if (b.type === 'submit' || /^(搜索|search|找商品|查询|百度一下|go)$/.test(txt) || cls.includes('search')) {
                matchedBtn = b;
                break;
              }
            }
            if (matchedBtn) {
              try { matchedBtn.click(); } catch (_) {}
              break;
            }
          }
        }
      }
    }

    return {
      ok: true,
      target: opts.target,
      tag: el.tagName.toLowerCase(),
      value: el.isContentEditable ? el.textContent : el.value,
      ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
    };
  }

  function select(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, notFound: true, error: '未找到下拉选择元素: ' + opts.target };
    ensureInView(el);
    fx.highlight(el, undefined, undefined, false, '选择 · ' + cleanText(String(opts.value ?? ''), 28));
    const want = String(opts.value ?? '');
    if (el.tagName === 'SELECT') {
      let matched = null;
      for (const opt of Array.from(el.options)) {
        if (opt.value === want || cleanText(opt.textContent) === want) {
          matched = opt;
          break;
        }
      }
      if (!matched) {
        const lower = want.toLowerCase();
        matched = Array.from(el.options).find(o => cleanText(o.textContent).toLowerCase().includes(lower));
      }
      if (!matched) return { ok: false, error: '未找到匹配选项: ' + want };
      setNativeValue(el, matched.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: matched.value, label: cleanText(matched.textContent) };
    }
    return click({ target: opts.target });
  }

  function parseKeyCombo(rawKey, opts = {}) {
    const res = {
      key: String(rawKey || '').trim(),
      ctrl: Boolean(opts.ctrl),
      meta: Boolean(opts.meta),
      alt: Boolean(opts.alt),
      shift: Boolean(opts.shift),
    };
    if (res.key.includes('+') && res.key.length > 1) {
      const parts = res.key.split('+').map(p => p.trim()).filter(Boolean);
      const main = parts.pop() || '';
      for (const mod of parts) {
        const m = mod.toLowerCase();
        if (m === 'cmd' || m === 'meta' || m === 'command' || m === 'super') res.meta = true;
        else if (m === 'ctrl' || m === 'control') res.ctrl = true;
        else if (m === 'alt' || m === 'option' || m === 'opt') res.alt = true;
        else if (m === 'shift') res.shift = true;
      }
      res.key = main;
    }
    const lower = res.key.toLowerCase();
    if (lower === 'esc') res.key = 'Escape';
    else if (lower === 'space' || lower === 'spacebar') res.key = ' ';
    else if (lower === 'del') res.key = 'Delete';
    else if (lower === 'return') res.key = 'Enter';
    return res;
  }

  function press(opts = {}) {
    const el = opts.target ? resolveTarget(opts.target) : (document.activeElement || document.body);
    if (!el) return { ok: false, notFound: Boolean(opts.target), error: '未找到目标元素' };
    const parsed = parseKeyCombo(opts.key, opts);
    if (!parsed.key) return { ok: false, error: '缺少 key 参数' };
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (opts.target && typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }

    if (opts.dryRun) {
      const formTarget = el.closest && el.closest('form')
        ? String(el.closest('form').getAttribute('target') || '').trim().toLowerCase()
        : '';
      return {
        ok: true,
        key: parsed.key,
        modifiers: { ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift },
        activeTag: ((doc.activeElement || el).tagName || '').toLowerCase(),
        ...(formTarget === '_blank' ? { mayOpenNewTab: true } : {}),
      };
    }

    const key = parsed.key;
    const lower = key.toLowerCase();
    const isEditable = el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';

    const beforeHref = location.href;
    const prevented = dispatchKey(el, key, parsed);

    if ((parsed.meta || parsed.ctrl) && lower === 'a' && isEditable) {
      if (el.isContentEditable) {
        try {
          const sel = win.getSelection();
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (_) {}
      } else if (typeof el.select === 'function') {
        try { el.select(); } catch (_) {}
      }
    } else if ((key === 'Backspace' || key === 'Delete') && isEditable) {
      if (el.isContentEditable) {
        try { doc.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete', false); } catch (_) {}
      } else {
        const cur = String(el.value || '');
        const s = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
        const e = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
        let next = cur;
        if (s !== e) next = cur.slice(0, s) + cur.slice(e);
        else if (key === 'Backspace' && s > 0) next = cur.slice(0, s - 1) + cur.slice(s);
        else if (key === 'Delete' && s < cur.length) next = cur.slice(0, s) + cur.slice(s + 1);
        if (next !== cur) {
          setNativeValue(el, next);
          el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward' }));
        }
      }
    } else if (key === 'Tab') {
      const all = [];
      collectElements(doc.body || document.body, all, 3000);
      const focusables = all.filter(c => isVisible(c) && !c.disabled && (INTERACTIVE_TAGS.has(c.tagName) || c.isContentEditable || parseInt(c.getAttribute('tabindex') || '-1', 10) >= 0));
      if (focusables.length > 0) {
        const curIdx = focusables.indexOf(doc.activeElement || el);
        const nextIdx = parsed.shift
          ? (curIdx <= 0 ? focusables.length - 1 : curIdx - 1)
          : (curIdx + 1) % focusables.length;
        const nextEl = focusables[nextIdx];
        if (nextEl && typeof nextEl.focus === 'function') {
          try { nextEl.focus(); } catch (_) {}
          fx.highlight(nextEl, undefined, undefined, false);
        }
      }
    } else if (key === 'Enter' && !prevented && location.href === beforeHref && el.closest && el.closest('form')) {
      try { el.closest('form').requestSubmit(); } catch (_) {}
    }
    const formTarget = key === 'Enter' && el.closest && el.closest('form')
      ? String(el.closest('form').getAttribute('target') || '').trim().toLowerCase()
      : '';
    return {
      ok: true,
      key,
      modifiers: { ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift },
      activeTag: ((doc.activeElement || el).tagName || '').toLowerCase(),
      ...(formTarget === '_blank' ? { mayOpenNewTab: true } : {}),
    };
  }

  function hover(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, notFound: true, error: '未找到悬停元素: ' + opts.target };
    ensureInView(el);
    const vr = getViewportRect(el);
    const lr = el.getBoundingClientRect();
    const win = ownerWin(el);
    const x = vr.left + vr.width / 2;
    const y = vr.top + vr.height / 2;
    fx.highlight(el, x, y, false, '悬停 · ' + (accessibleName(el) || opts.target));
    const init = { bubbles: true, cancelable: true, view: win, clientX: lr.left + lr.width / 2, clientY: lr.top + lr.height / 2 };
    try { el.dispatchEvent(new win.PointerEvent('pointerover', init)); } catch (_) {}
    try { el.dispatchEvent(new win.PointerEvent('pointerenter', { ...init, bubbles: false })); } catch (_) {}
    el.dispatchEvent(new win.MouseEvent('mouseover', init));
    el.dispatchEvent(new win.MouseEvent('mouseenter', { ...init, bubbles: false }));
    el.dispatchEvent(new win.MouseEvent('mousemove', init));
    return {
      ok: true,
      target: opts.target,
      name: accessibleName(el),
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
    };
  }

  function findBestScrollContainer(explicitSelector) {
    if (explicitSelector) {
      return resolveTarget(explicitSelector);
    }
    const rootEl = document.scrollingElement || document.documentElement;
    if (rootEl && rootEl.scrollHeight > window.innerHeight + 8) {
      return null; // 主文档本身可滚，直接用 window
    }
    // SPA 应用壳模式（如 Notion / Slack / 后台管理系统）：自动查找视口中央或面积最大的内部可滚容器
    const centerEl = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    let cur = centerEl;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = window.getComputedStyle(cur);
      if (st && /(auto|scroll|overlay)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 20) {
        return cur;
      }
      cur = cur.parentElement;
    }
    let best = null;
    let bestArea = 0;
    const all = [];
    collectElements(document.body, all, 2000);
    for (const el of all) {
      if (el.scrollHeight <= el.clientHeight + 20) continue;
      const st = window.getComputedStyle(el);
      if (!st || !/(auto|scroll|overlay)/.test(st.overflowY)) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function scroll(opts = {}) {
    // 默认使用 instant 滚动，确保 scrollY 与紧随其后的 --snapshot 100% 确定且无动画延迟
    const behavior = opts.smooth === true ? 'smooth' : 'instant';
    if (opts.target) {
      const el = resolveTarget(opts.target);
      if (!el) return { ok: false, notFound: true, error: '未找到滚动目标元素: ' + opts.target };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior });
      fx.highlight(el, undefined, undefined, false);
      const doc = document.documentElement;
      return {
        ok: true,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: doc.scrollHeight,
        clientHeight: window.innerHeight,
        atBottom: window.scrollY + window.innerHeight >= doc.scrollHeight - 4,
      };
    }

    const dir = String(opts.direction || 'down').toLowerCase();
    const dirLabel = dir === 'up' ? '向上' : dir === 'top' ? '顶部' : dir === 'bottom' ? '底部' : dir === 'left' ? '向左' : dir === 'right' ? '向右' : '向下';
    const container = findBestScrollContainer(opts.container);
    if (container) {
      const amount = Number.isFinite(opts.amount) && opts.amount > 0
        ? opts.amount
        : Math.round(container.clientHeight * 0.75);
      if (dir === 'top') container.scrollTo({ top: 0, behavior });
      else if (dir === 'bottom') container.scrollTo({ top: container.scrollHeight, behavior });
      else if (dir === 'up') container.scrollBy({ top: -amount, behavior });
      else if (dir === 'left') container.scrollBy({ left: -amount, behavior });
      else if (dir === 'right') container.scrollBy({ left: amount, behavior });
      else container.scrollBy({ top: amount, behavior });
      fx.highlight(null, window.innerWidth * 0.5, window.innerHeight * 0.5, false, '滚动 · ' + dirLabel + ' ' + amount + 'px');
      return {
        ok: true,
        container: buildCssPath(container) || container.tagName.toLowerCase(),
        scrollX: Math.round(container.scrollLeft),
        scrollY: Math.round(container.scrollTop),
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        atBottom: container.scrollTop + container.clientHeight >= container.scrollHeight - 4,
      };
    }

    const amount = Number.isFinite(opts.amount) && opts.amount > 0
      ? opts.amount
      : Math.round(window.innerHeight * 0.75);
    if (dir === 'top') window.scrollTo({ top: 0, behavior });
    else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
    else if (dir === 'up') window.scrollBy({ top: -amount, behavior });
    else if (dir === 'left') window.scrollBy({ left: -amount, behavior });
    else if (dir === 'right') window.scrollBy({ left: amount, behavior });
    else window.scrollBy({ top: amount, behavior });
    fx.highlight(null, window.innerWidth * 0.5, window.innerHeight * 0.5, false, '滚动 · ' + dirLabel + ' ' + amount + 'px');
    const doc = document.documentElement;
    return {
      ok: true,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollHeight: doc.scrollHeight,
      clientHeight: window.innerHeight,
      atBottom: window.scrollY + window.innerHeight >= doc.scrollHeight - 4,
    };
  }

  const TRACKING_PARAMS = new Set([
    'spm', 'utparam', 'scm', 'abbucket', 'ns', 'pvid', 'xxc', 'clickid',
    'fbclid', 'gclid', '_t', 'tracelog', 'ali_trackid', 'rn', 's', 'bcoffset',
    'ntoffset', 'p4ppushleft', 'cps', 'sourceType', 'suid', 'shareUniqueId'
  ]);

  function resolveAbsUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || /^javascript:/i.test(s) || /^data:/i.test(s)) return s;
    try { return new URL(s, location.href).href; } catch (_) { return s; }
  }

  function cleanHref(raw) {
    const abs = resolveAbsUrl(raw);
    if (!abs || !/^https?:/i.test(abs)) return cleanText(abs, 80);
    try {
      const u = new URL(abs);
      for (const k of Array.from(u.searchParams.keys())) {
        const lk = k.toLowerCase();
        if (TRACKING_PARAMS.has(k) || TRACKING_PARAMS.has(lk) || lk.startsWith('utm_')) {
          u.searchParams.delete(k);
        }
      }
      return cleanText(u.href, 96);
    } catch (_) {
      return cleanText(abs, 80);
    }
  }

  function tableToMarkdown(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const matrix = rows.map(tr =>
      Array.from(tr.children)
        .filter(c => c.tagName === 'TH' || c.tagName === 'TD')
        .map(cell => cleanText(cell.textContent, 120).replace(/\|/g, '\\|'))
    ).filter(r => r.length > 0);
    if (!matrix.length) return '';
    const cols = Math.max(...matrix.map(r => r.length));
    const pad = r => Array.from({ length: cols }, (_, i) => r[i] || '');
    const head = pad(matrix[0]);
    const out = [
      '| ' + head.join(' | ') + ' |',
      '| ' + head.map(() => '---').join(' | ') + ' |',
    ];
    for (let i = 1; i < matrix.length; i++) {
      out.push('| ' + pad(matrix[i]).join(' | ') + ' |');
    }
    return '\n\n' + out.join('\n') + '\n\n';
  }

  function toMarkdown(root) {
    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'IFRAME', 'TEMPLATE']);
    const chunks = [];
    function walk(node, listDepth = 0) {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.replace(/\s+/g, ' ');
        if (t.trim()) chunks.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (SKIP.has(node.tagName)) return;
      if (node.hidden) return;
      if (node.id === '__wise-auto-fx-root' || node.id === '__wise-auto-som-root' || node.id === '__wise-auto-spotlight-root') return;
      if (node.style && (node.style.display === 'none' || node.style.visibility === 'hidden')) return;
      const tag = node.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const lvl = parseInt(tag[1], 10);
        const txt = cleanText(node.textContent, 300);
        if (txt) chunks.push('\n\n' + '#'.repeat(lvl) + ' ' + txt + '\n\n');
        return;
      }
      if (tag === 'TABLE') {
        chunks.push(tableToMarkdown(node));
        return;
      }
      if (tag === 'HR') {
        chunks.push('\n\n---\n\n');
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        const txt = cleanText(node.textContent, 800);
        if (txt) chunks.push('\n\n> ' + txt + '\n\n');
        return;
      }
      if (tag === 'PRE') {
        const codeEl = node.querySelector('code');
        const langMatch = codeEl && (codeEl.className || '').match(/language-([a-z0-9_+-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        chunks.push('\n\n```' + lang + '\n' + (node.textContent || '').trim() + '\n```\n\n');
        return;
      }
      if (tag === 'CODE') {
        chunks.push('`' + (node.textContent || '').trim() + '`');
        return;
      }
      if (tag === 'A' && node.getAttribute('href')) {
        const txt = cleanText(node.textContent, 160);
        const href = resolveAbsUrl(node.getAttribute('href'));
        if (txt) chunks.push('[' + txt + '](' + href + ')');
        return;
      }
      if (tag === 'IMG') {
        const alt = cleanText(node.getAttribute('alt') || '', 100);
        const src = resolveAbsUrl(node.getAttribute('src') || '');
        if (alt || src) chunks.push('![' + alt + '](' + src + ')');
        return;
      }
      if (tag === 'LI') {
        chunks.push('\n' + '  '.repeat(listDepth) + '- ');
        for (const c of node.childNodes) walk(c, listDepth + 1);
        return;
      }
      if (tag === 'BR') { chunks.push('\n'); return; }
      const isBlock = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|TR)$/.test(tag);
      if (isBlock) chunks.push('\n');
      for (const c of node.childNodes) walk(c, listDepth);
      if (isBlock) chunks.push('\n');
    }
    walk(root || document.body, 0);
    return chunks.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function get(opts = {}) {
    const kind = String(opts.kind || 'text').toLowerCase();
    if (kind === 'title') return { ok: true, value: document.title || '' };
    if (kind === 'url') return { ok: true, value: location.href };
    if (kind === 'meta') {
      return {
        ok: true,
        url: location.href,
        title: document.title || '',
        readyState: document.readyState,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: document.documentElement.scrollHeight },
      };
    }
    let el = opts.target ? resolveTarget(opts.target) : null;
    if (!opts.target) {
      if (opts.main) {
        el = document.querySelector('main, article, [role="main"]') || document.body;
      } else {
        el = document.body;
      }
    }
    if (!el) return { ok: false, error: '未找到目标元素: ' + opts.target };
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 40000;
    if (kind === 'text') {
      const t = (el.innerText || el.textContent || '').trim();
      return { ok: true, value: t.slice(0, maxChars), truncated: t.length > maxChars };
    }
    if (kind === 'markdown' || kind === 'md') {
      const md = toMarkdown(el);
      return { ok: true, value: md.slice(0, maxChars), truncated: md.length > maxChars };
    }
    if (kind === 'html') {
      const h = el.outerHTML || '';
      return { ok: true, value: h.slice(0, maxChars), truncated: h.length > maxChars };
    }
    if (kind === 'value') {
      return { ok: true, value: el.isContentEditable ? el.textContent : (el.value ?? '') };
    }
    if (kind === 'attr') {
      return { ok: true, value: el.getAttribute(String(opts.name || '')) };
    }
    if (kind === 'rect') {
      const r = getViewportRect(el);
      return { ok: true, value: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } };
    }
    return { ok: false, error: '不支持的 get 类型: ' + kind };
  }

  function assertCheck(opts = {}) {
    const kind = String(opts.kind || '').toLowerCase();
    const op = String(opts.op || 'contains').toLowerCase();
    const expected = opts.expected !== undefined && opts.expected !== null ? String(opts.expected) : '';
    const negate = Boolean(opts.negate);

    function matchStr(actual) {
      if (op === 'equals' || op === 'eq') return actual === expected;
      if (op === 'matches' || op === 'regex') {
        try { return new RegExp(expected, 'i').test(actual); } catch (_) { return false; }
      }
      return actual.toLowerCase().includes(expected.toLowerCase());
    }

    let rawPassed = false;
    let actual = null;
    if (kind === 'title') {
      actual = document.title || '';
      rawPassed = matchStr(actual);
    } else if (kind === 'url') {
      actual = location.href;
      rawPassed = matchStr(actual);
    } else if (kind === 'text') {
      const el = opts.target ? resolveTarget(opts.target) : document.body;
      actual = el ? (el.innerText || el.textContent || '') : '';
      rawPassed = matchStr(actual);
      actual = cleanText(actual, 200);
    } else if (kind === 'visible') {
      const el = resolveTarget(opts.target || expected);
      actual = Boolean(el && isVisible(el));
      rawPassed = actual === true;
    } else if (kind === 'hidden') {
      const el = resolveTarget(opts.target || expected);
      actual = !el || !isVisible(el);
      rawPassed = actual === true;
    } else if (kind === 'checked') {
      const el = resolveTarget(opts.target || expected);
      actual = Boolean(el && (el.checked || el.getAttribute('aria-checked') === 'true'));
      rawPassed = actual === true;
    } else if (kind === 'value') {
      const el = resolveTarget(opts.target);
      actual = el ? String(el.isContentEditable ? el.textContent : (el.value ?? '')) : '';
      rawPassed = matchStr(actual);
    } else {
      return { ok: false, passed: false, error: '不支持的断言类型: ' + kind };
    }
    const passed = negate ? !rawPassed : rawPassed;
    return { ok: passed, passed, kind, op, negate, expected, actual };
  }

  function checkWait(opts = {}) {
    if (window.__wiseProbe && window.__wiseProbe.userEscAt && (Date.now() - window.__wiseProbe.userEscAt) < 1500) {
      return { done: false, userCancelled: true };
    }
    if (opts.idle || opts.networkIdle) {
      const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs > 0 ? opts.settleMs : 250;
      const elapsedMs = Number.isFinite(opts.elapsedMs) ? opts.elapsedMs : 0;
      const probe = window.__wiseProbe;
      const inflight = probe
        ? (typeof probe.getActiveInflight === 'function' ? probe.getActiveInflight() : (probe.inflight || 0))
        : 0;
      const now = Date.now();
      const netIdleMs = probe ? (now - (probe.lastActivityAt || 0)) : settleMs;
      const domIdleMs = probe && probe.lastMutationAt ? (now - probe.lastMutationAt) : settleMs;
      const hasBody = Boolean(document.body && document.body.childElementCount > 0);
      const complete = document.readyState === 'complete';
      const interactiveUsable = (complete || (document.readyState === 'interactive' && hasBody));
      const strictDone = complete && inflight === 0 && netIdleMs >= settleMs && domIdleMs >= settleMs;
      // 电商/重型 SPA 常有慢速广告/图片阻塞 onload 或持续轮询：1.2s 后只要 DOM 可用且稳定即放行
      const softDone = elapsedMs >= 1200 && interactiveUsable && inflight <= 2 && domIdleMs >= settleMs;
      return {
        done: strictDone || softDone,
        readyState: document.readyState,
        inflight,
        idleMs: Math.min(netIdleMs, domIdleMs),
        netIdleMs,
        domIdleMs,
      };
    }
    if (opts.load) {
      return { done: document.readyState === 'complete', readyState: document.readyState, url: location.href };
    }
    if (opts.fn || opts.condition) {
      const expr = String(opts.fn || opts.condition || '').trim();
      if (!expr) return { done: true };
      try {
        const ok = Boolean((new Function('return (' + expr + ')'))());
        return { done: ok };
      } catch (_) {
        return { done: false };
      }
    }
    const wantHidden = opts.state === 'hidden' || opts.negate === true;
    if (opts.url) {
      const matched = location.href.toLowerCase().includes(String(opts.url).toLowerCase());
      return { done: wantHidden ? !matched : matched, url: location.href };
    }
    if (opts.text) {
      const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      const matched = bodyText.toLowerCase().includes(String(opts.text).toLowerCase());
      return { done: wantHidden ? !matched : matched };
    }
    if (opts.target) {
      const el = resolveTarget(opts.target);
      const vis = Boolean(el && isVisible(el));
      return { done: wantHidden ? !vis : vis };
    }
    return { done: true };
  }

  function find(opts = {}) {
    const query = String(opts.query || opts.text || '').trim().toLowerCase();
    const wantRole = String(opts.role || '').trim().toLowerCase();
    const wantTag = String(opts.tag || '').trim().toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
    const all = [];
    collectElements(document.body, all, 4000);
    const matches = [];
    let nextSeq = state.refs.size;
    // 建立反向索引以复用已有 @eN
    const elToRef = new Map();
    for (const [k, v] of state.refs.entries()) elToRef.set(v, k);

    for (const el of all) {
      if (matches.length >= limit) break;
      if (!isVisible(el)) continue;
      const role = inferRole(el);
      const tag = el.tagName.toLowerCase();
      if (wantRole && role !== wantRole) continue;
      if (wantTag && tag !== wantTag) continue;
      const name = accessibleName(el);
      if (query) {
        const hay = (name + ' ' + role + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('href') || '')).toLowerCase();
        if (!hay.includes(query)) continue;
      }
      let ref = elToRef.get(el);
      if (!ref) {
        nextSeq += 1;
        ref = '@e' + nextSeq;
        state.refs.set(ref, el);
        elToRef.set(el, ref);
        state.refMeta.set(ref, { ref, role, name, cssPath: buildCssPath(el) });
      }
      const r = getViewportRect(el);
      matches.push({
        ref,
        role,
        tag,
        name,
        interactive: isInteractive(el),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      });
    }
    return { ok: true, count: matches.length, matches };
  }

  function drag(opts = {}) {
    const fromEl = opts.from ? resolveTarget(opts.from) : null;
    const toEl = opts.to ? resolveTarget(opts.to) : null;
    if (opts.from && !fromEl) return { ok: false, notFound: true, error: '未找到拖拽起点元素: ' + opts.from };
    if (opts.to && !toEl) return { ok: false, notFound: true, error: '未找到拖拽终点元素: ' + opts.to };
    if (fromEl) ensureInView(fromEl);
    if (toEl) ensureInView(toEl);
    const r1 = fromEl ? getViewportRect(fromEl) : null;
    const r2 = toEl ? getViewportRect(toEl) : null;
    const x1 = typeof opts.x1 === 'number' ? opts.x1 : (r1 ? r1.left + r1.width / 2 : 0);
    const y1 = typeof opts.y1 === 'number' ? opts.y1 : (r1 ? r1.top + r1.height / 2 : 0);
    const x2 = typeof opts.x2 === 'number' ? opts.x2 : (r2 ? r2.left + r2.width / 2 : x1 + (opts.dx || 0));
    const y2 = typeof opts.y2 === 'number' ? opts.y2 : (r2 ? r2.top + r2.height / 2 : y1 + (opts.dy || 0));
    const src = fromEl || document.elementFromPoint(x1, y1) || document.body;
    const dst = toEl || document.elementFromPoint(x2, y2) || document.body;
    const steps = Math.max(2, Math.min(20, Number(opts.steps) || 6));

    const dt = typeof DataTransfer === 'function' ? new DataTransfer() : undefined;
    const downInit = { bubbles: true, cancelable: true, view: window, clientX: x1, clientY: y1, button: 0, buttons: 1 };
    fx.highlight(src, x1, y1, true);
    try { src.dispatchEvent(new PointerEvent('pointerdown', downInit)); } catch (_) {}
    src.dispatchEvent(new MouseEvent('mousedown', downInit));
    try { src.dispatchEvent(new DragEvent('dragstart', { ...downInit, dataTransfer: dt })); } catch (_) {}

    for (let i = 1; i <= steps; i++) {
      const cx = x1 + ((x2 - x1) * i) / steps;
      const cy = y1 + ((y2 - y1) * i) / steps;
      const moveInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, buttons: 1 };
      const cur = document.elementFromPoint(cx, cy) || dst;
      try { cur.dispatchEvent(new PointerEvent('pointermove', moveInit)); } catch (_) {}
      cur.dispatchEvent(new MouseEvent('mousemove', moveInit));
      try { cur.dispatchEvent(new DragEvent('dragover', { ...moveInit, dataTransfer: dt })); } catch (_) {}
    }

    const upInit = { bubbles: true, cancelable: true, view: window, clientX: x2, clientY: y2, button: 0, buttons: 0 };
    fx.highlight(dst, x2, y2, true);
    try { dst.dispatchEvent(new DragEvent('drop', { ...upInit, dataTransfer: dt })); } catch (_) {}
    try { dst.dispatchEvent(new PointerEvent('pointerup', upInit)); } catch (_) {}
    dst.dispatchEvent(new MouseEvent('mouseup', upInit));
    try { src.dispatchEvent(new DragEvent('dragend', { ...upInit, dataTransfer: dt })); } catch (_) {}
    return {
      ok: true,
      from: { x: Math.round(x1), y: Math.round(y1) },
      to: { x: Math.round(x2), y: Math.round(y2) },
    };
  }

  function highlight(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, notFound: true, error: '未找到高亮目标元素: ' + opts.target };
    ensureInView(el);
    const r = getViewportRect(el);
    const existing = document.getElementById('__wise-auto-spotlight-root');
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = '__wise-auto-spotlight-root';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    const shadow = host.attachShadow({ mode: 'open' });
    const labelText = String(opts.label || opts.target || '').slice(0, 80);
    const left = Math.max(0, r.left - 2);
    const top = Math.max(0, r.top - 2);
    const width = Math.max(10, Math.min(window.innerWidth - left, r.width + 4));
    const height = Math.max(10, Math.min(window.innerHeight - top, r.height + 4));
    const badgeTop = top >= 24 ? top - 22 : top + 4;
    shadow.innerHTML = `
      <style>
        .spot {
          position:fixed; box-sizing:border-box;
          left:${left}px; top:${top}px;
          width:${width}px; height:${height}px;
          border:3px solid #dc3522; border-radius:3px;
          background:transparent;
          box-shadow:0 0 0 1px rgba(255,255,255,0.72), 0 1px 4px rgba(220,53,34,0.24);
        }
        .badge {
          position:fixed; left:${left}px; top:${badgeTop}px;
          background:#dc3522; color:#fff; font:600 11px/18px -apple-system,sans-serif;
          padding:0 7px; border-radius:3px; box-shadow:0 2px 6px rgba(0,0,0,0.24);
        }
      </style>
      <div class="spot"></div>
      ${labelText ? `<div class="badge"></div>` : ''}
    `;
    if (labelText) {
      shadow.querySelector('.badge').textContent = labelText;
    }
    (document.documentElement || document.body).appendChild(host);
    const duration = Number.isFinite(opts.durationMs) && opts.durationMs > 0 ? Math.min(opts.durationMs, 15000) : 3000;
    setTimeout(() => { try { host.remove(); } catch (_) {} }, duration);
    return {
      ok: true,
      target: opts.target,
      name: accessibleName(el),
      rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    };
  }

  function decodeBase64ToBytes(b64) {
    const bin = atob(String(b64 || ''));
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function findFileInput(targetEl) {
    if (targetEl) {
      if (targetEl.tagName === 'INPUT' && (targetEl.getAttribute('type') || '').toLowerCase() === 'file') {
        return targetEl;
      }
      const inside = targetEl.querySelector && targetEl.querySelector('input[type="file"]');
      if (inside) return inside;
      let p = targetEl.parentElement;
      for (let d = 0; p && d < 3; d++, p = p.parentElement) {
        const near = p.querySelector && p.querySelector('input[type="file"]');
        if (near) return near;
      }
    }
    const all = [];
    collectElements(document.body, all, 4000);
    for (const el of all) {
      if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file') {
        return el;
      }
    }
    return null;
  }

  function upload(opts = {}) {
    const filesSpec = Array.isArray(opts.files) ? opts.files : [];
    if (!filesSpec.length) return { ok: false, error: '缺少上传文件列表' };
    const targetEl = opts.target ? resolveTarget(opts.target) : null;
    if (opts.target && !targetEl) return { ok: false, notFound: true, error: '未找到上传目标元素: ' + opts.target };

    const fileInput = findFileInput(targetEl);
    const hostEl = fileInput || targetEl;
    if (!hostEl) return { ok: false, error: '页面中未找到文件上传控件（input[type="file"]）' };

    const win = ownerWin(hostEl);
    const dt = new win.DataTransfer();
    const names = [];
    for (const f of filesSpec) {
      const bytes = decodeBase64ToBytes(f.base64);
      const file = new win.File([bytes], f.name || 'upload.bin', {
        type: f.mime || 'application/octet-stream',
        lastModified: Date.now(),
      });
      dt.items.add(file);
      names.push(file.name);
    }

    const highlightTarget = (targetEl && isVisible(targetEl))
      ? targetEl
      : (isVisible(hostEl) ? hostEl : (hostEl.parentElement && isVisible(hostEl.parentElement) ? hostEl.parentElement : null));
    if (highlightTarget) {
      ensureInView(highlightTarget);
      fx.highlight(highlightTarget, undefined, undefined, true, '上传 · ' + (names[0] || '文件'));
    }

    if (fileInput) {
      try {
        fileInput.files = dt.files;
      } catch (e) {
        return { ok: false, error: '写入 input.files 失败: ' + String(e && e.message || e) };
      }
      fileInput.dispatchEvent(new win.Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new win.Event('change', { bubbles: true }));
      return {
        ok: true,
        mode: 'file-input',
        count: names.length,
        files: names,
        target: opts.target || buildCssPath(fileInput),
      };
    }

    // 目标不是 file input 时回退为拖拽上传（适配富文本编辑器 / 封面拖拽区）
    const r = targetEl.getBoundingClientRect();
    const dropInit = {
      bubbles: true,
      cancelable: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      dataTransfer: dt,
    };
    try { targetEl.dispatchEvent(new win.DragEvent('dragenter', dropInit)); } catch (_) {}
    try { targetEl.dispatchEvent(new win.DragEvent('dragover', dropInit)); } catch (_) {}
    try { targetEl.dispatchEvent(new win.DragEvent('drop', dropInit)); } catch (_) {}
    return {
      ok: true,
      mode: 'drop',
      count: names.length,
      files: names,
      target: opts.target,
    };
  }

  function paste(opts = {}) {
    const el = opts.target ? resolveTarget(opts.target) : (document.activeElement || document.body);
    if (!el) return { ok: false, notFound: true, error: '未找到粘贴目标元素: ' + opts.target };
    if (el !== document.body && isVisible(el)) {
      ensureInView(el);
      fx.highlight(el, undefined, undefined, false, '粘贴 · ' + (opts.files && opts.files.length ? '图片' : opts.html ? '富文本' : '文本'));
    }
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (opts.replace === true && el.isContentEditable) {
      try {
        const sel = win.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (_) {}
    }
    const dt = typeof win.DataTransfer === 'function' ? new win.DataTransfer() : null;
    const filesSpec = Array.isArray(opts.files) ? opts.files : [];
    const pastedFiles = [];
    if (dt) {
      if (typeof opts.html === 'string' && opts.html.length > 0) {
        try { dt.setData('text/html', opts.html); } catch (_) {}
        if (!opts.text) {
          try {
            const tmp = doc.createElement('div');
            tmp.innerHTML = opts.html;
            dt.setData('text/plain', tmp.textContent || '');
          } catch (_) {}
        }
      }
      if (typeof opts.text === 'string' && opts.text.length > 0) {
        try { dt.setData('text/plain', opts.text); } catch (_) {}
      }
      for (const f of filesSpec) {
        const bytes = decodeBase64ToBytes(f.base64);
        const file = new win.File([bytes], f.name || 'pasted.png', {
          type: f.mime || 'application/octet-stream',
          lastModified: Date.now(),
        });
        dt.items.add(file);
        pastedFiles.push(file.name);
      }
    }

    let handledByListener = false;
    try {
      const ev = new win.ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      handledByListener = !el.dispatchEvent(ev);
    } catch (_) {
      try {
        const ev = new win.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: dt });
        handledByListener = !el.dispatchEvent(ev);
      } catch (_) {}
    }

    if (!handledByListener && !pastedFiles.length) {
      if (el.isContentEditable) {
        if (typeof opts.html === 'string' && opts.html.length > 0) {
          try { doc.execCommand('insertHTML', false, opts.html); } catch (_) {}
        } else if (typeof opts.text === 'string' && opts.text.length > 0) {
          try { doc.execCommand('insertText', false, opts.text); } catch (_) {}
        }
      } else if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof opts.text === 'string') {
        const cur = String(el.value || '');
        const s = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
        const e = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
        const next = cur.slice(0, s) + opts.text + cur.slice(e);
        setNativeValue(el, next);
        el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: opts.text }));
      }
    }

    return {
      ok: true,
      target: opts.target || el.tagName.toLowerCase(),
      handledByListener,
      files: pastedFiles,
      hasHtml: Boolean(opts.html),
      hasText: Boolean(opts.text),
    };
  }

  function consoleLogs(opts = {}) {
    const p = window.__wiseProbe || { console: [], errors: [] };
    const level = String(opts.level || 'all').toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 50;
    let logs = Array.isArray(p.console) ? p.console.slice() : [];
    if (level !== 'all') {
      logs = logs.filter(item => item.level === level);
    }
    const errors = Array.isArray(p.errors) ? p.errors.slice() : [];
    const out = {
      ok: true,
      totalLogs: logs.length,
      totalErrors: errors.length,
      logs: logs.slice(-limit),
      errors: errors.slice(-limit),
    };
    if (opts.clear && window.__wiseProbe) {
      window.__wiseProbe.console = [];
      window.__wiseProbe.errors = [];
    }
    return out;
  }

  function networkLogs(opts = {}) {
    const p = window.__wiseProbe || { network: [], inflight: 0 };
    const failedOnly = Boolean(opts.failed);
    const filter = String(opts.filter || '').trim().toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 50;
    let reqs = Array.isArray(p.network) ? p.network.slice() : [];
    if (failedOnly) reqs = reqs.filter(r => !r.ok || r.status >= 400 || r.status === 0);
    if (filter) reqs = reqs.filter(r => String(r.url || '').toLowerCase().includes(filter));
    const out = {
      ok: true,
      inflight: p.inflight || 0,
      total: reqs.length,
      requests: reqs.slice(-limit),
    };
    if (opts.clear && window.__wiseProbe) {
      window.__wiseProbe.network = [];
    }
    return out;
  }

  function diagnostics(opts = {}) {
    const p = window.__wiseProbe || { console: [], errors: [], network: [], inflight: 0 };
    const consoleErrors = (p.console || []).filter(c => c.level === 'error');
    const consoleWarns = (p.console || []).filter(c => c.level === 'warn');
    const uncaught = p.errors || [];
    const failedNet = (p.network || []).filter(r => !r.ok || r.status >= 400 || r.status === 0);
    const out = {
      ok: true,
      url: location.href,
      title: document.title || '',
      readyState: document.readyState,
      inflightRequests: p.inflight || 0,
      summary: {
        consoleErrors: consoleErrors.length,
        consoleWarnings: consoleWarns.length,
        uncaughtErrors: uncaught.length,
        failedRequests: failedNet.length,
        totalRequests: (p.network || []).length,
      },
      consoleErrors: consoleErrors.slice(-20),
      uncaughtErrors: uncaught.slice(-20),
      failedRequests: failedNet.slice(-20),
    };
    if (opts.clear && window.__wiseProbe) {
      window.__wiseProbe.console = [];
      window.__wiseProbe.errors = [];
      window.__wiseProbe.network = [];
    }
    return out;
  }

  function storage(opts = {}) {
    const area = String(opts.area || 'local').toLowerCase() === 'session' ? window.sessionStorage : window.localStorage;
    const op = String(opts.op || 'get').toLowerCase();
    try {
      if (op === 'clear') {
        area.clear();
        return { ok: true, cleared: true };
      }
      if (op === 'remove' || op === 'delete') {
        if (!opts.key) return { ok: false, error: '缺少 key' };
        area.removeItem(String(opts.key));
        return { ok: true, removed: String(opts.key) };
      }
      if (op === 'set') {
        if (!opts.key) return { ok: false, error: '缺少 key' };
        area.setItem(String(opts.key), String(opts.value ?? ''));
        return { ok: true, key: String(opts.key) };
      }
      if (opts.key) {
        return { ok: true, key: String(opts.key), value: area.getItem(String(opts.key)) };
      }
      const entries = {};
      for (let i = 0; i < Math.min(area.length, 100); i++) {
        const k = area.key(i);
        if (k !== null) entries[k] = String(area.getItem(k) || '').slice(0, 300);
      }
      return { ok: true, count: area.length, entries };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  function dialog(opts = {}) {
    if (!window.__wiseProbe) {
      window.__wiseProbe = { v: 2, console: [], errors: [], network: [], dialogs: [], dialogPolicy: null, inflight: 0, lastActivityAt: Date.now() };
    }
    const p = window.__wiseProbe;
    const mode = String(opts.mode || opts.action || 'list').toLowerCase();
    if (mode === 'accept' || mode === 'dismiss') {
      p.dialogPolicy = { action: mode, text: opts.text !== undefined ? String(opts.text) : undefined };
      return { ok: true, policy: p.dialogPolicy };
    }
    if (mode === 'reset' || mode === 'clear' || mode === 'off') {
      p.dialogPolicy = null;
      if (opts.clear) p.dialogs = [];
      return { ok: true, policy: null };
    }
    return { ok: true, policy: p.dialogPolicy, dialogs: (p.dialogs || []).slice(-30) };
  }

  function extract(opts = {}) {
    const kind = String(opts.kind || 'cards').toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 60) : 24;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const viewportOnly = opts.viewport === true;

    if (kind === 'tables') {
      const tables = Array.from(document.querySelectorAll('table')).filter(t => isVisible(t)).slice(0, 6);
      const md = tables.map(t => tableToMarkdown(t)).filter(Boolean).join('\n');
      return { ok: true, kind: 'tables', count: tables.length, content: md || '(无可见表格)' };
    }

    if (kind === 'forms') {
      const all = [];
      collectElements(document.body, all, 4000);
      const elToRef = new Map();
      for (const [k, v] of state.refs.entries()) elToRef.set(v, k);
      let nextSeq = state.refs.size;
      const lines = [];
      for (const el of all) {
        if (lines.length >= limit) break;
        const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
        if (!isField) continue;
        if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
        if (!isVisible(el)) continue;
        let ref = elToRef.get(el);
        if (!ref) {
          nextSeq++;
          ref = '@e' + nextSeq;
          state.refs.set(ref, el);
          elToRef.set(el, ref);
          state.refMeta.set(ref, { ref, role: inferRole(el), name: accessibleName(el), cssPath: buildCssPath(el) });
        }
        const role = inferRole(el);
        const name = accessibleName(el);
        const val = el.isContentEditable ? cleanText(el.textContent, 80) : cleanText(el.value, 80);
        const req = el.required ? ' (required)' : '';
        lines.push(ref + ' [' + role + '] ' + JSON.stringify(name) + (val ? ' value=' + JSON.stringify(val) : '') + req);
      }
      return { ok: true, kind: 'forms', count: lines.length, url: location.href, title: document.title || '', tree: lines.join('\n') };
    }

    if (kind === 'links') {
      const root = document.querySelector('main, article, [role="main"]') || document.body;
      const all = [];
      collectElements(root, all, 3500);
      const seen = new Set();
      const elToRef = new Map();
      for (const [k, v] of state.refs.entries()) elToRef.set(v, k);
      let nextSeq = state.refs.size;
      const lines = [];
      for (const el of all) {
        if (lines.length >= limit) break;
        if (el.tagName !== 'A' || !el.getAttribute('href')) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1) continue;
        if (viewportOnly && (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw)) continue;
        const href = cleanHref(el.getAttribute('href'));
        const txt = cleanText(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '', 100);
        if (!txt || seen.has(href)) continue;
        seen.add(href);
        let ref = elToRef.get(el);
        if (!ref) {
          nextSeq++;
          ref = '@e' + nextSeq;
          state.refs.set(ref, el);
          elToRef.set(el, ref);
          state.refMeta.set(ref, { ref, role: 'link', name: txt, cssPath: buildCssPath(el) });
        }
        lines.push(ref + ' ' + JSON.stringify(txt) + ' -> ' + href);
      }
      return { ok: true, kind: 'links', count: lines.length, url: location.href, title: document.title || '', tree: lines.join('\n') };
    }

    if (kind === 'detail') {
      const h1 = document.querySelector('h1');
      const heading = cleanText((h1 && h1.textContent) || document.title || '', 200);
      const excerpt = buildPageExcerpt(1200);
      // 抽取可见核心行动按钮并绑定 @eN（加入购物车/立即购买/保存为草稿/发表等）
      const all = [];
      collectElements(document.body, all, 3000);
      const elToRef = new Map();
      for (const [k, v] of state.refs.entries()) elToRef.set(v, k);
      let nextSeq = state.refs.size;
      const actions = [];
      const priceHints = [];
      const seenPrice = new Set();
      for (const el of all) {
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 12) continue;
        if (el.children.length === 0 && priceHints.length < 8) {
          const t = cleanText(el.textContent || '', 60);
          if (t && /(?:[¥￥$]\s*\d|已售|月销|评分|好评|折|券后|优惠后)/.test(t) && !seenPrice.has(t)) {
            seenPrice.add(t);
            priceHints.push(t);
          }
        }
        if (actions.length < 16 && (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button')) {
          if (r.bottom < 0 || r.top > vh || !isVisible(el)) continue;
          const name = accessibleName(el);
          if (!name || name.length > 32) continue;
          let ref = elToRef.get(el);
          if (!ref) {
            nextSeq++;
            ref = '@e' + nextSeq;
            state.refs.set(ref, el);
            elToRef.set(el, ref);
            state.refMeta.set(ref, { ref, role: 'button', name, cssPath: buildCssPath(el) });
          }
          actions.push(ref + ' [button] ' + JSON.stringify(name));
        }
      }
      const sections = [];
      if (heading) sections.push('# ' + heading);
      if (priceHints.length) sections.push('highlights: ' + priceHints.join(' | '));
      if (actions.length) sections.push('actions:\n' + actions.join('\n'));
      if (excerpt) sections.push('--- excerpt ---\n' + excerpt);
      return {
        ok: true,
        kind: 'detail',
        url: location.href,
        title: document.title || '',
        count: actions.length,
        content: sections.join('\n'),
      };
    }

    // 默认 cards：自动抽取主内容区商品/搜索结果/信息流卡片并绑定 @eN（同商品 URL 合并取最全文本，零导航噪声）
    const mainRoot = document.querySelector('main, [role="main"], #content, #mainsrp-itemlist, .search-content') || document.body;
    const all = [];
    collectElements(mainRoot, all, 4500);
    const byUrl = new Map();
    const elToRef = new Map();
    for (const [k, v] of state.refs.entries()) elToRef.set(v, k);
    let nextSeq = state.refs.size;
    for (const el of all) {
      if (el.tagName !== 'A' || !el.getAttribute('href')) continue;
      if (el.closest && el.closest('nav, header, footer, aside')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 32) continue;
      if (viewportOnly && (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw)) continue;
      const href = cleanHref(el.getAttribute('href'));
      if (!href || /^javascript:/i.test(href) || href === location.href) continue;
      const rawName = accessibleName(el);
      const text = enrichCardName(el, rawName);
      if (!text || text.length < 6) continue;
      const urlKey = href.split('#')[0];
      const existing = byUrl.get(urlKey);
      // 同一商品常有图片链接和标题链接两条 <a>，合并保留文本更丰富的那条
      if (existing) {
        if (text.length > existing.text.length) {
          existing.text = text;
          existing.el = el;
        }
        continue;
      }
      byUrl.set(urlKey, { el, text, hasPrice: /[¥￥$]\s*\d/.test(text) });
      if (byUrl.size >= limit * 2) break;
    }
    const entries = Array.from(byUrl.values()).slice(0, limit);
    const cards = [];
    for (const item of entries) {
      let ref = elToRef.get(item.el);
      if (!ref) {
        nextSeq++;
        ref = '@e' + nextSeq;
        state.refs.set(ref, item.el);
        elToRef.set(item.el, ref);
        state.refMeta.set(ref, { ref, role: 'link', name: item.text, cssPath: buildCssPath(item.el) });
      }
      cards.push(ref + ' ' + item.text);
    }
    return {
      ok: true,
      kind: 'cards',
      url: location.href,
      title: document.title || '',
      count: cards.length,
      tree: cards.join('\n'),
    };
  }

  function resolveFormField(hint) {
    const h = String(hint || '').trim();
    if (!h) return null;
    if (/^(@e\d+|ref=|placeholder[=:]|label[=:]|aria[=:]|role[=:]|text[=:]|css=|#|\.|\[)/i.test(h)) {
      return resolveTarget(h);
    }
    return (
      resolveTarget('placeholder=' + h) ||
      resolveTarget('label=' + h) ||
      resolveTarget('aria=' + h) ||
      deepQuerySelector('input[name="' + h.replace(/"/g, '\\"') + '"], textarea[name="' + h.replace(/"/g, '\\"') + '"], select[name="' + h.replace(/"/g, '\\"') + '"]')
    );
  }

  function fillForm(opts = {}) {
    const fields = opts.fields && typeof opts.fields === 'object' ? opts.fields : {};
    const entries = Object.entries(fields);
    if (!entries.length) return { ok: false, error: 'fill-form 需要非空 fields 对象' };
    const filled = [];
    const failed = [];
    for (const [hint, val] of entries) {
      const el = resolveFormField(hint);
      if (!el) {
        failed.push({ field: hint, error: '未找到表单字段: ' + hint });
        continue;
      }
      // 复用已有 fill / select 逻辑并写入原生事件
      const tmpRef = '__form_' + filled.length;
      state.refs.set('@e99000' + filled.length, el);
      const keyRef = '@e99000' + filled.length;
      const res = el.tagName === 'SELECT'
        ? select({ target: keyRef, value: String(val ?? '') })
        : fill({ target: keyRef, value: String(val ?? ''), html: opts.html === true });
      state.refs.delete(keyRef);
      if (res && res.ok) filled.push({ field: hint, tag: el.tagName.toLowerCase() });
      else failed.push({ field: hint, error: (res && res.error) || '填写失败' });
    }
    let submitted = false;
    let mayOpenNewTab = false;
    if (opts.submit && failed.length === 0) {
      const submitTarget = typeof opts.submit === 'string' ? opts.submit : 'button[type="submit"], input[type="submit"]';
      const clickRes = click({ target: submitTarget });
      submitted = Boolean(clickRes && clickRes.ok);
      mayOpenNewTab = Boolean(clickRes && clickRes.mayOpenNewTab);
    }
    return {
      ok: failed.length === 0,
      ...(filled.length === 0 && failed.length > 0 ? { notFound: true } : {}),
      filledCount: filled.length,
      failedCount: failed.length,
      filled,
      ...(failed.length ? { failed, error: failed[0].error } : {}),
      ...(opts.submit ? { submitted } : {}),
      ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
    };
  }

  function runDomBatch(opts = {}) {
    const steps = Array.isArray(opts.steps) ? opts.steps : [];
    const continueOnError = Boolean(opts.continueOnError);
    const out = [];
    let allOk = true;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const act = st.action;
      const args = st.args || {};
      let res;
      try {
        if (act === 'fill') res = fill(args);
        else if (act === 'select') res = select(args);
        else if (act === 'hover') res = hover(args);
        else if (act === 'scroll') res = scroll(args);
        else if (act === 'highlight') res = highlight(args);
        else if (act === 'press' || act === 'key') res = press(args);
        else res = { ok: false, error: '不支持的批处理 DOM 动作: ' + act };
      } catch (e) {
        res = { ok: false, error: String(e && e.message || e) };
      }
      out.push(res);
      if (!res || res.ok === false) {
        allOk = false;
        if (!continueOnError) break;
      }
    }
    return { ok: allOk, results: out };
  }

  window.__wiseAuto = {
    version: 16,
    snapshot,
    extract,
    fillForm,
    runDomBatch,
    som,
    click,
    fill,
    select,
    press,
    hover,
    scroll,
    drag,
    find,
    highlight,
    upload,
    paste,
    console: consoleLogs,
    network: networkLogs,
    diagnostics,
    storage,
    dialog,
    get,
    assert: assertCheck,
    checkWait,
    fx,
  };
  return true;
})();
"##;

/// RAII 守卫：自动化执行期间点亮 Antigravity 风格边框与状态提示，结束/异常时自动熄灭。
struct AutomationSessionGuard {
    app: AppHandle,
    label: String,
    active: bool,
}

impl AutomationSessionGuard {
    fn start(app: &AppHandle, label: &str, action: &str, detail: Option<&str>) -> Self {
        web_preview::emit_automation_state(app, label, true, action, detail);
        Self {
            app: app.clone(),
            label: label.to_string(),
            active: true,
        }
    }

    fn switch_tab(&mut self, new_label: &str, action: &str, detail: Option<&str>) {
        if !self.active {
            self.label = new_label.to_string();
            self.active = true;
            web_preview::emit_automation_state(&self.app, new_label, true, action, detail);
            return;
        }
        if self.label != new_label {
            web_preview::emit_automation_state(&self.app, &self.label, false, "idle", None);
            self.label = new_label.to_string();
        }
        web_preview::emit_automation_state(&self.app, &self.label, true, action, detail);
    }
}

impl Drop for AutomationSessionGuard {
    fn drop(&mut self) {
        if self.active {
            web_preview::emit_automation_state(&self.app, &self.label, false, "idle", None);
        }
    }
}

fn unwrap_eval_json(raw: &str) -> Result<Value, String> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析页面返回值失败：{e}"))?;
    match parsed {
        Value::String(inner) => Ok(serde_json::from_str(&inner).unwrap_or(Value::String(inner))),
        other => Ok(other),
    }
}

async fn eval_webview_json(
    webview: &tauri::Webview,
    script: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    webview
        .eval_with_callback(script, move |result| {
            if let Ok(mut guard) = tx.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(result);
                }
            }
        })
        .map_err(|e| format!("页面脚本执行失败：{e}"))?;
    let raw = tokio::time::timeout(Duration::from_millis(timeout_ms), rx)
        .await
        .map_err(|_| format!("页面脚本执行超时（>{timeout_ms}ms）"))?
        .map_err(|_| "页面脚本回调通道异常关闭".to_string())?;
    unwrap_eval_json(&raw)
}

/// 记录每个子 webview 已注入 `__wiseAuto` 的页面加载代数，避免每次调用重传/重解析 65KB 运行时。
fn runtime_injected_epochs() -> &'static Mutex<HashMap<String, u64>> {
    static MAP: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_runtime_cached_for(label: &str, epoch: u64) -> bool {
    epoch > 0
        && runtime_injected_epochs()
            .lock()
            .ok()
            .and_then(|m| m.get(label).copied())
            == Some(epoch)
}

fn mark_runtime_cached(label: &str, epoch: u64) {
    if epoch > 0 {
        if let Ok(mut m) = runtime_injected_epochs().lock() {
            m.insert(label.to_string(), epoch);
        }
    }
}

async fn call_runtime(
    webview: &tauri::Webview,
    method: &str,
    args: &Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    let label = webview.label();
    let epoch = web_preview::page_load_seq(label);
    let method_json = serde_json::to_string(method).unwrap_or_else(|_| "\"\"".to_string());
    let args_json = serde_json::to_string(args).map_err(|e| e.to_string())?;

    // 快路径：运行时已驻留页面内存时仅发送 ~190 字节脚本（免除 65KB JS 重复解析与 IPC 开销）
    if is_runtime_cached_for(label, epoch) {
        let fast_script = format!(
            "(function(){{try{{var a=window.__wiseAuto;if(!a||a.version!=={ver})return '{{\"__wiseNeedInit\":true}}';return JSON.stringify(a[{method_json}]({args_json}));}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()",
            ver = RUNTIME_VERSION,
        );
        let fast_res = eval_webview_json(webview, &fast_script, timeout_ms).await?;
        if fast_res.get("__wiseNeedInit").and_then(Value::as_bool) != Some(true) {
            return Ok(fast_res);
        }
    }

    // 首次注入或页面重载后自动回退为单次注入+调用，并缓存当前加载代数
    let full_script = format!(
        "(function(){{ try {{ {runtime}; const res = window.__wiseAuto[{method_json}]({args_json}); return JSON.stringify(res); }} catch (e) {{ return JSON.stringify({{ ok: false, error: String(e && e.message || e) }}); }} }})()",
        runtime = WEB_AUTOMATION_RUNTIME_JS,
    );
    let res = eval_webview_json(webview, &full_script, timeout_ms).await?;
    mark_runtime_cached(label, web_preview::page_load_seq(label).max(epoch));
    Ok(res)
}

fn screenshots_dir() -> Result<PathBuf, String> {
    let dir = crate::wise_dir()
        .map_err(|e| format!("无法解析 ~/.wise：{e}"))?
        .join("web-automation")
        .join("screenshots");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败：{e}"))?;
    Ok(dir)
}

fn resolve_screenshot_path(out: Option<&str>, is_jpeg: bool) -> Result<PathBuf, String> {
    if let Some(raw) = out.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw);
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("创建截图输出目录失败：{e}"))?;
            }
        }
        return Ok(path);
    }
    let dir = screenshots_dir()?;
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f");
    let ext = if is_jpeg { "jpg" } else { "png" };
    Ok(dir.join(format!("web-{ts}.{ext}")))
}

#[cfg(target_os = "macos")]
fn encode_tiff_bytes_blocking(
    tiff_bytes: Vec<u8>,
    is_jpeg: bool,
    quality: f64,
) -> Result<(Vec<u8>, u32, u32), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::{NSData, NSDictionary, NSNumber, NSString};

    unsafe {
        let tiff = NSData::with_bytes(&tiff_bytes);
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
            .ok_or_else(|| "无法创建位图表示".to_string())?;
        let width = rep.pixelsWide().max(0) as u32;
        let height = rep.pixelsHigh().max(0) as u32;
        let data = if is_jpeg {
            let key = NSString::from_str("NSImageCompressionFactor");
            let val = NSNumber::new_f64(quality.clamp(0.1, 1.0));
            let props: objc2::rc::Retained<NSDictionary<NSString, AnyObject>> = objc2::msg_send![
                objc2::class!(NSDictionary),
                dictionaryWithObject: &*val,
                forKey: &*key
            ];
            let encoded: Option<objc2::rc::Retained<NSData>> = objc2::msg_send![
                &*rep,
                representationUsingType: NSBitmapImageFileType::JPEG,
                properties: &*props
            ];
            encoded
        } else {
            let props: objc2::rc::Retained<NSDictionary<NSString, AnyObject>> =
                objc2::msg_send![objc2::class!(NSDictionary), dictionary];
            let encoded: Option<objc2::rc::Retained<NSData>> = objc2::msg_send![
                &*rep,
                representationUsingType: NSBitmapImageFileType::PNG,
                properties: &*props
            ];
            encoded
        };
        let data = data.ok_or_else(|| "图像编码失败".to_string())?;
        Ok((data.to_vec(), width, height))
    }
}

#[cfg(target_os = "macos")]
async fn capture_native_screenshot(
    webview: &tauri::Webview,
    is_jpeg: bool,
    quality: f64,
    crop_rect: Option<(f64, f64, f64, f64)>,
    max_width_px: Option<f64>,
) -> Result<(Vec<u8>, u32, u32), String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSData, NSNumber, NSPoint, NSRect, NSSize};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx_cell = std::sync::Arc::new(Mutex::new(Some(tx)));
    let tx_for_block = tx_cell.clone();

    webview
        .with_webview(move |platform_webview| {
            unsafe {
                let wk_webview = platform_webview.inner() as *mut AnyObject;
                if wk_webview.is_null() {
                    if let Ok(mut g) = tx_for_block.lock() {
                        if let Some(s) = g.take() {
                            let _ = s.send(Err("WKWebView 实例为空".to_string()));
                        }
                    }
                    return;
                }
                let tx_cb = tx_for_block.clone();
                let block = RcBlock::new(move |image: *mut AnyObject, error: *mut AnyObject| {
                    // 主线程仅提取原始 TIFF 缓冲，JPEG/PNG 编码移至后台线程，避免阻塞 UI 渲染
                    let result = (|| -> Result<Vec<u8>, String> {
                        if !error.is_null() {
                            let desc: *mut AnyObject = objc2::msg_send![error, localizedDescription];
                            let msg = if !desc.is_null() {
                                let utf8: *const std::ffi::c_char =
                                    objc2::msg_send![desc, UTF8String];
                                if !utf8.is_null() {
                                    std::ffi::CStr::from_ptr(utf8).to_string_lossy().to_string()
                                } else {
                                    "WKWebView 截图失败".to_string()
                                }
                            } else {
                                "WKWebView 截图失败".to_string()
                            };
                            return Err(msg);
                        }
                        if image.is_null() {
                            return Err("WKWebView 返回空图像".to_string());
                        }
                        let tiff: Option<objc2::rc::Retained<NSData>> =
                            objc2::msg_send![image, TIFFRepresentation];
                        let tiff = tiff.ok_or_else(|| "无法获取图像 TIFF 数据".to_string())?;
                        Ok(tiff.to_vec())
                    })();
                    if let Ok(mut g) = tx_cb.lock() {
                        if let Some(s) = g.take() {
                            let _ = s.send(result);
                        }
                    }
                });
                let cfg_ptr: *mut AnyObject = if crop_rect.is_some() || max_width_px.is_some() {
                    if let Some(cls) = objc2::runtime::AnyClass::get(c"WKSnapshotConfiguration") {
                        let alloc: *mut AnyObject = objc2::msg_send![cls, alloc];
                        let cfg: *mut AnyObject = objc2::msg_send![alloc, init];
                        if !cfg.is_null() {
                            if let Some((x, y, w, h)) = crop_rect {
                                let rect = NSRect::new(
                                    NSPoint::new(x.max(0.0), y.max(0.0)),
                                    NSSize::new(w.max(1.0), h.max(1.0)),
                                );
                                let _: () = objc2::msg_send![cfg, setRect: rect];
                            }
                            if let Some(max_px) = max_width_px.filter(|v| v.is_finite() && *v >= 320.0) {
                                let bounds: NSRect = objc2::msg_send![wk_webview, bounds];
                                let src_w = crop_rect.map(|r| r.2).unwrap_or(bounds.size.width);
                                let win_ptr: *mut AnyObject = objc2::msg_send![wk_webview, window];
                                let scale: f64 = if !win_ptr.is_null() {
                                    let s: f64 = objc2::msg_send![win_ptr, backingScaleFactor];
                                    if s.is_finite() && s > 0.0 { s } else { 1.0 }
                                } else {
                                    1.0
                                };
                                // 将 Retina 2x 截图按比例限制在 max_px（默认 1280px），像素量直降 4x
                                if src_w > 1.0 && src_w * scale > max_px {
                                    let target_pt = (max_px / scale).clamp(320.0, src_w);
                                    let width_num = NSNumber::new_f64(target_pt);
                                    let _: () = objc2::msg_send![cfg, setSnapshotWidth: &*width_num];
                                }
                            }
                        }
                        cfg
                    } else {
                        std::ptr::null_mut()
                    }
                } else {
                    std::ptr::null_mut()
                };
                let _: () = objc2::msg_send![
                    wk_webview,
                    takeSnapshotWithConfiguration: cfg_ptr,
                    completionHandler: &*block
                ];
                if !cfg_ptr.is_null() {
                    let _: () = objc2::msg_send![cfg_ptr, release];
                }
            }
        })
        .map_err(|e| format!("调度原生截图失败：{e}"))?;

    let tiff_bytes = tokio::time::timeout(Duration::from_millis(8000), rx)
        .await
        .map_err(|_| "原生截图超时".to_string())?
        .map_err(|_| "原生截图回调异常关闭".to_string())??;

    tokio::task::spawn_blocking(move || encode_tiff_bytes_blocking(tiff_bytes, is_jpeg, quality))
        .await
        .map_err(|e| format!("后台图像编码任务异常：{e}"))?
}

#[cfg(not(target_os = "macos"))]
async fn capture_native_screenshot(
    _webview: &tauri::Webview,
    _is_jpeg: bool,
    _quality: f64,
    _crop_rect: Option<(f64, f64, f64, f64)>,
    _max_width_px: Option<f64>,
) -> Result<(Vec<u8>, u32, u32), String> {
    Err("当前平台的原生子 WebView 截图暂未支持，请使用 `wise browse screenshot`".to_string())
}

/// macOS 原生 AppKit `NSEvent` 点击注入：直接派发至目标 `WKWebView`（不劫持物理光标、无需辅助功能权限），
/// 触发 WebKit 原生 `isTrusted: true` 鼠标事件，并原生穿透跨域 `<iframe>` 与严格反爬控件。
#[cfg(target_os = "macos")]
async fn native_click_webview(
    webview: &tauri::Webview,
    x: f64,
    y: f64,
    right: bool,
    double: bool,
) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSPoint, NSRect};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_cell = std::sync::Arc::new(Mutex::new(Some(tx)));
    let tx_for_cb = tx_cell.clone();

    webview
        .with_webview(move |platform_webview| {
            let res = unsafe {
                let wk_webview = platform_webview.inner() as *mut AnyObject;
                if wk_webview.is_null() {
                    Err("WKWebView 实例为空".to_string())
                } else {
                    let window: *mut AnyObject = objc2::msg_send![wk_webview, window];
                    if window.is_null() {
                        Err("WKWebView 未挂载到窗口，无法派发原生点击".to_string())
                    } else {
                        let bounds: NSRect = objc2::msg_send![wk_webview, bounds];
                        let is_flipped: bool = objc2::msg_send![wk_webview, isFlipped];
                        let raw_zoom: f64 = objc2::msg_send![wk_webview, pageZoom];
                        let zoom = if raw_zoom.is_finite() && raw_zoom > 0.0 {
                            raw_zoom.clamp(0.25, 4.0)
                        } else {
                            1.0
                        };
                        let vx = (x * zoom).clamp(0.0, bounds.size.width.max(1.0) - 1.0);
                        let vy = (y * zoom).clamp(0.0, bounds.size.height.max(1.0) - 1.0);
                        let local_y = if is_flipped { vy } else { bounds.size.height - vy };
                        let local_pt = NSPoint::new(vx, local_y);
                        let win_pt: NSPoint = objc2::msg_send![
                            wk_webview,
                            convertPoint: local_pt,
                            toView: std::ptr::null::<AnyObject>()
                        ];
                        let win_num: isize = objc2::msg_send![window, windowNumber];
                        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
                        let timestamp = if libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut ts) == 0 {
                            (ts.tv_sec as f64) + (ts.tv_nsec as f64) / 1_000_000_000.0
                        } else {
                            0.0
                        };
                        let flags = NSEventModifierFlags::empty();
                        let down_type = if right {
                            NSEventType::RightMouseDown
                        } else {
                            NSEventType::LeftMouseDown
                        };
                        let up_type = if right {
                            NSEventType::RightMouseUp
                        } else {
                            NSEventType::LeftMouseUp
                        };
                        let clicks: isize = if double && !right { 2 } else { 1 };
                        let mut ok = true;
                        for click_count in 1..=clicks {
                            let down_ev: *mut AnyObject = objc2::msg_send![
                                objc2::class!(NSEvent),
                                mouseEventWithType: down_type,
                                location: win_pt,
                                modifierFlags: flags,
                                timestamp: timestamp,
                                windowNumber: win_num,
                                context: std::ptr::null::<AnyObject>(),
                                eventNumber: 0isize,
                                clickCount: click_count,
                                pressure: 1.0f32
                            ];
                            let up_ev: *mut AnyObject = objc2::msg_send![
                                objc2::class!(NSEvent),
                                mouseEventWithType: up_type,
                                location: win_pt,
                                modifierFlags: flags,
                                timestamp: timestamp + 0.015,
                                windowNumber: win_num,
                                context: std::ptr::null::<AnyObject>(),
                                eventNumber: 0isize,
                                clickCount: click_count,
                                pressure: 0.0f32
                            ];
                            if down_ev.is_null() || up_ev.is_null() {
                                ok = false;
                                break;
                            }
                            if right {
                                let _: () = objc2::msg_send![wk_webview, rightMouseDown: down_ev];
                                let _: () = objc2::msg_send![wk_webview, rightMouseUp: up_ev];
                            } else {
                                let _: () = objc2::msg_send![wk_webview, mouseDown: down_ev];
                                let _: () = objc2::msg_send![wk_webview, mouseUp: up_ev];
                            }
                        }
                        if ok {
                            Ok(())
                        } else {
                            Err("构造 macOS 原生鼠标事件失败".to_string())
                        }
                    }
                }
            };
            if let Ok(mut g) = tx_for_cb.lock() {
                if let Some(sender) = g.take() {
                    let _ = sender.send(res);
                }
            }
        })
        .map_err(|e| format!("调度原生点击失败：{e}"))?;

    tokio::time::timeout(Duration::from_millis(5000), rx)
        .await
        .map_err(|_| "原生点击超时".to_string())?
        .map_err(|_| "原生点击回调异常关闭".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn native_click_webview(
    _webview: &tauri::Webview,
    _x: f64,
    _y: f64,
    _right: bool,
    _double: bool,
) -> Result<(), String> {
    Err("当前平台暂不支持原生 isTrusted 点击事件注入".to_string())
}

/// 解析快捷键组合与 macOS ANSI 虚拟键码，供原生 `NSEvent` 键盘注入与单测复用。
pub(crate) fn parse_native_key_spec(
    raw_key: &str,
    mut ctrl: bool,
    mut meta: bool,
    mut alt: bool,
    mut shift: bool,
) -> (String, u16, bool, bool, bool, bool) {
    let trimmed = raw_key.trim();
    let mut main_key = trimmed.to_string();
    if trimmed.contains('+') && trimmed.len() > 1 {
        let mut parts: Vec<&str> = trimmed
            .split('+')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(last) = parts.pop() {
            main_key = last.to_string();
            for m in parts {
                match m.to_ascii_lowercase().as_str() {
                    "cmd" | "meta" | "command" | "super" => meta = true,
                    "ctrl" | "control" => ctrl = true,
                    "alt" | "option" | "opt" => alt = true,
                    "shift" => shift = true,
                    _ => {}
                }
            }
        }
    }
    let (chars, code): (String, u16) = match main_key.to_ascii_lowercase().as_str() {
        "enter" | "return" => ("\r".to_string(), 36),
        "tab" => ("\t".to_string(), 48),
        "escape" | "esc" => ("\u{1b}".to_string(), 53),
        "backspace" => ("\u{7f}".to_string(), 51),
        "delete" | "del" => ("\u{f728}".to_string(), 117),
        "space" | "spacebar" | " " => (" ".to_string(), 49),
        "arrowup" | "up" => ("\u{f700}".to_string(), 126),
        "arrowdown" | "down" => ("\u{f701}".to_string(), 125),
        "arrowleft" | "left" => ("\u{f702}".to_string(), 123),
        "arrowright" | "right" => ("\u{f703}".to_string(), 124),
        "home" => ("\u{f729}".to_string(), 115),
        "end" => ("\u{f72b}".to_string(), 119),
        "pageup" => ("\u{f72c}".to_string(), 116),
        "pagedown" => ("\u{f72d}".to_string(), 121),
        _ => {
            let code = match main_key.chars().next().map(|c| c.to_ascii_lowercase()) {
                Some('a') => 0,
                Some('s') => 1,
                Some('d') => 2,
                Some('f') => 3,
                Some('h') => 4,
                Some('g') => 5,
                Some('z') => 6,
                Some('x') => 7,
                Some('c') => 8,
                Some('v') => 9,
                Some('b') => 11,
                Some('q') => 12,
                Some('w') => 13,
                Some('e') => 14,
                Some('r') => 15,
                Some('y') => 16,
                Some('t') => 17,
                Some('1') => 18,
                Some('2') => 19,
                Some('3') => 20,
                Some('4') => 21,
                Some('6') => 22,
                Some('5') => 23,
                Some('=') => 24,
                Some('9') => 25,
                Some('7') => 26,
                Some('-') => 27,
                Some('8') => 28,
                Some('0') => 29,
                Some(']') => 30,
                Some('o') => 31,
                Some('u') => 32,
                Some('[') => 33,
                Some('i') => 34,
                Some('p') => 35,
                Some('l') => 37,
                Some('j') => 38,
                Some('\'') => 39,
                Some('k') => 40,
                Some(';') => 41,
                Some('\\') => 42,
                Some(',') => 43,
                Some('/') => 44,
                Some('n') => 45,
                Some('m') => 46,
                Some('.') => 47,
                Some('`') => 50,
                _ => 0,
            };
            (main_key, code)
        }
    };
    (chars, code, ctrl, meta, alt, shift)
}

/// macOS 原生 `MouseMoved` 悬停注入：真正激活 WebKit CSS `:hover` 伪类菜单与浮层，且不移动物理鼠标。
#[cfg(target_os = "macos")]
async fn native_hover_webview(webview: &tauri::Webview, x: f64, y: f64) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSPoint, NSRect};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_cell = std::sync::Arc::new(Mutex::new(Some(tx)));
    let tx_for_cb = tx_cell.clone();

    webview
        .with_webview(move |platform_webview| {
            let res = unsafe {
                let wk_webview = platform_webview.inner() as *mut AnyObject;
                if wk_webview.is_null() {
                    Err("WKWebView 实例为空".to_string())
                } else {
                    let window: *mut AnyObject = objc2::msg_send![wk_webview, window];
                    if window.is_null() {
                        Err("WKWebView 未挂载到窗口".to_string())
                    } else {
                        let bounds: NSRect = objc2::msg_send![wk_webview, bounds];
                        let is_flipped: bool = objc2::msg_send![wk_webview, isFlipped];
                        let raw_zoom: f64 = objc2::msg_send![wk_webview, pageZoom];
                        let zoom = if raw_zoom.is_finite() && raw_zoom > 0.0 {
                            raw_zoom.clamp(0.25, 4.0)
                        } else {
                            1.0
                        };
                        let vx = (x * zoom).clamp(0.0, bounds.size.width.max(1.0) - 1.0);
                        let vy = (y * zoom).clamp(0.0, bounds.size.height.max(1.0) - 1.0);
                        let local_y = if is_flipped { vy } else { bounds.size.height - vy };
                        let local_pt = NSPoint::new(vx, local_y);
                        let win_pt: NSPoint = objc2::msg_send![
                            wk_webview,
                            convertPoint: local_pt,
                            toView: std::ptr::null::<AnyObject>()
                        ];
                        let win_num: isize = objc2::msg_send![window, windowNumber];
                        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
                        let timestamp = if libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut ts) == 0 {
                            (ts.tv_sec as f64) + (ts.tv_nsec as f64) / 1_000_000_000.0
                        } else {
                            0.0
                        };
                        let move_ev: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSEvent),
                            mouseEventWithType: NSEventType::MouseMoved,
                            location: win_pt,
                            modifierFlags: NSEventModifierFlags::empty(),
                            timestamp: timestamp,
                            windowNumber: win_num,
                            context: std::ptr::null::<AnyObject>(),
                            eventNumber: 0isize,
                            clickCount: 0isize,
                            pressure: 0.0f32
                        ];
                        if move_ev.is_null() {
                            Err("构造 macOS 原生悬停事件失败".to_string())
                        } else {
                            let _: () = objc2::msg_send![wk_webview, mouseMoved: move_ev];
                            Ok(())
                        }
                    }
                }
            };
            if let Ok(mut g) = tx_for_cb.lock() {
                if let Some(sender) = g.take() {
                    let _ = sender.send(res);
                }
            }
        })
        .map_err(|e| format!("调度原生悬停失败：{e}"))?;

    tokio::time::timeout(Duration::from_millis(3000), rx)
        .await
        .map_err(|_| "原生悬停超时".to_string())?
        .map_err(|_| "原生悬停回调异常关闭".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn native_hover_webview(_webview: &tauri::Webview, _x: f64, _y: f64) -> Result<(), String> {
    Ok(())
}

/// macOS 原生 `KeyDown`/`KeyUp` 键盘事件注入（`isTrusted: true`，支持跨域 iframe 与复杂快捷键）。
#[cfg(target_os = "macos")]
async fn native_key_webview(
    webview: &tauri::Webview,
    raw_key: &str,
    ctrl: bool,
    meta: bool,
    alt: bool,
    shift: bool,
) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSPoint, NSString};

    let (chars, key_code, ctrl, meta, alt, shift) =
        parse_native_key_spec(raw_key, ctrl, meta, alt, shift);
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_cell = std::sync::Arc::new(Mutex::new(Some(tx)));
    let tx_for_cb = tx_cell.clone();

    webview
        .with_webview(move |platform_webview| {
            let res = unsafe {
                let wk_webview = platform_webview.inner() as *mut AnyObject;
                if wk_webview.is_null() {
                    Err("WKWebView 实例为空".to_string())
                } else {
                    let window: *mut AnyObject = objc2::msg_send![wk_webview, window];
                    if window.is_null() {
                        Err("WKWebView 未挂载到窗口，无法派发原生按键".to_string())
                    } else {
                        let win_num: isize = objc2::msg_send![window, windowNumber];
                        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
                        let timestamp = if libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut ts) == 0 {
                            (ts.tv_sec as f64) + (ts.tv_nsec as f64) / 1_000_000_000.0
                        } else {
                            0.0
                        };
                        let mut flags = NSEventModifierFlags::empty();
                        if ctrl {
                            flags |= NSEventModifierFlags::Control;
                        }
                        if meta {
                            flags |= NSEventModifierFlags::Command;
                        }
                        if alt {
                            flags |= NSEventModifierFlags::Option;
                        }
                        if shift {
                            flags |= NSEventModifierFlags::Shift;
                        }
                        let chars_ns = NSString::from_str(&chars);
                        let down_ev: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSEvent),
                            keyEventWithType: NSEventType::KeyDown,
                            location: NSPoint::new(0.0, 0.0),
                            modifierFlags: flags,
                            timestamp: timestamp,
                            windowNumber: win_num,
                            context: std::ptr::null::<AnyObject>(),
                            characters: &*chars_ns,
                            charactersIgnoringModifiers: &*chars_ns,
                            isARepeat: false,
                            keyCode: key_code
                        ];
                        let up_ev: *mut AnyObject = objc2::msg_send![
                            objc2::class!(NSEvent),
                            keyEventWithType: NSEventType::KeyUp,
                            location: NSPoint::new(0.0, 0.0),
                            modifierFlags: flags,
                            timestamp: timestamp + 0.012,
                            windowNumber: win_num,
                            context: std::ptr::null::<AnyObject>(),
                            characters: &*chars_ns,
                            charactersIgnoringModifiers: &*chars_ns,
                            isARepeat: false,
                            keyCode: key_code
                        ];
                        if down_ev.is_null() || up_ev.is_null() {
                            Err("构造 macOS 原生键盘事件失败".to_string())
                        } else {
                            let _: () = objc2::msg_send![wk_webview, keyDown: down_ev];
                            let _: () = objc2::msg_send![wk_webview, keyUp: up_ev];
                            Ok(())
                        }
                    }
                }
            };
            if let Ok(mut g) = tx_for_cb.lock() {
                if let Some(sender) = g.take() {
                    let _ = sender.send(res);
                }
            }
        })
        .map_err(|e| format!("调度原生按键失败：{e}"))?;

    tokio::time::timeout(Duration::from_millis(5000), rx)
        .await
        .map_err(|_| "原生按键超时".to_string())?
        .map_err(|_| "原生按键回调异常关闭".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn native_key_webview(
    _webview: &tauri::Webview,
    _raw_key: &str,
    _ctrl: bool,
    _meta: bool,
    _alt: bool,
    _shift: bool,
) -> Result<(), String> {
    Err("当前平台暂不支持原生 isTrusted 按键注入".to_string())
}

const MAX_UPLOAD_FILE_BYTES: u64 = 25 * 1024 * 1024;

fn infer_upload_mime(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("pdf") => "application/pdf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("json") => "application/json",
        Some("txt" | "log") => "text/plain",
        Some("md" | "markdown") => "text/markdown",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        Some("zip") => "application/zip",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

fn build_upload_payload(body: &Value) -> CResult<Value> {
    use base64::Engine as _;

    let mut raw_paths: Vec<String> = Vec::new();
    if let Some(arr) = body.get("files").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                raw_paths.push(s.to_string());
            }
        }
    } else if let Some(s) = str_field(body, &["files", "file", "path"]) {
        raw_paths.push(s.to_string());
    }
    if raw_paths.is_empty() {
        return Err(CollabError::invalid("upload 需要至少一个本地文件路径（files/file/path）"));
    }

    let mut encoded_files: Vec<Value> = Vec::with_capacity(raw_paths.len());
    for raw in raw_paths {
        let path = PathBuf::from(&raw);
        let meta = std::fs::metadata(&path).map_err(|e| {
            CollabError::new(codes::NOT_FOUND, format!("无法读取上传文件 {raw}：{e}"))
        })?;
        if !meta.is_file() {
            return Err(CollabError::invalid(format!("上传路径不是普通文件：{raw}")));
        }
        if meta.len() > MAX_UPLOAD_FILE_BYTES {
            return Err(CollabError::invalid(format!(
                "上传文件过大（上限 25MB）：{raw}"
            )));
        }
        let bytes = std::fs::read(&path).map_err(|e| {
            CollabError::new(codes::STORAGE_ERROR, format!("读取上传文件失败 {raw}：{e}"))
        })?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("upload.bin")
            .to_string();
        let mime = infer_upload_mime(&path);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        encoded_files.push(json!({
            "name": name,
            "mime": mime,
            "base64": b64,
        }));
    }

    let mut payload = json!({ "files": encoded_files });
    if let Some(target) = str_field(body, &["target", "selector"]) {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("target".to_string(), json!(target));
        }
    }
    Ok(payload)
}

fn clear_webview_fx(app: &AppHandle, label: &str) {
    if let Ok(wv) = web_preview::preview_webview_checked(app, label) {
        let _ = wv.eval("window.__wiseAuto && window.__wiseAuto.fx && window.__wiseAuto.fx.clear()");
    }
}

fn str_field<'a>(body: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = body.get(*k).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn bool_field(body: &Value, keys: &[&str], default: bool) -> bool {
    for k in keys {
        if let Some(b) = body.get(*k).and_then(Value::as_bool) {
            return b;
        }
    }
    default
}

fn u64_field(body: &Value, keys: &[&str], default: u64) -> u64 {
    for k in keys {
        if let Some(n) = body.get(*k).and_then(Value::as_u64) {
            return n;
        }
    }
    default
}

fn target_tab_arg<'a>(body: &'a Value) -> Option<&'a str> {
    str_field(body, &["tab", "label", "tabId"])
}

fn url_host_matches(actual: &str, requested: &str) -> bool {
    let req_lower = requested.trim().to_ascii_lowercase();
    let act_lower = actual.trim().to_ascii_lowercase();
    if act_lower.contains(&req_lower) {
        return true;
    }
    let req_with_scheme = if req_lower.contains("://") {
        req_lower
    } else {
        format!("https://{req_lower}")
    };
    if let (Ok(a), Ok(b)) = (tauri::Url::parse(&act_lower), tauri::Url::parse(&req_with_scheme)) {
        a.host_str() == b.host_str()
    } else {
        false
    }
}

fn is_page_usable(url: &str, ready: &str, loading: bool, has_body: bool, elapsed_ms: u64) -> bool {
    if url.is_empty() || url.starts_with("about:blank") {
        return false;
    }
    if ready == "complete" {
        return true;
    }
    if ready == "interactive" {
        return !loading || (has_body && elapsed_ms >= 500);
    }
    false
}

async fn handle_open(app: &AppHandle, body: &Value) -> CResult<Value> {
    let started = Instant::now();
    let start_global_gen = current_global_cancel_generation();
    let wait = bool_field(body, &["wait"], true);
    let with_snapshot = bool_field(body, &["snapshot"], false);
    let same_tab = bool_field(body, &["sameTab", "reuseTab", "reuse"], false);
    let timeout_ms = u64_field(body, &["timeoutMs", "timeout"], DEFAULT_OPEN_WAIT_TIMEOUT_MS)
        .clamp(500, 60_000);

    // 如果指定了已有 tab label、显式要求复用当前 tab、或当前活跃 tab 本身是 about:blank 空白页，
    // 直接原地导航该 tab（零新建标签页与 WKWebView 冷启动开销）
    let direct_tab_label = if let Some(tab) = target_tab_arg(body) {
        Some(
            web_preview::resolve_target_preview_label(app, Some(tab))
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?,
        )
    } else if same_tab {
        web_preview::resolve_target_preview_label(app, None).ok()
    } else {
        web_preview::list_preview_tabs(app)
            .into_iter()
            .find(|t| t.active && t.url.starts_with("about:blank"))
            .map(|t| t.label)
    };

    if let Some(label) = direct_tab_label {
        let start_gen = current_cancel_generation(&label);
        let raw_url = str_field(body, &["url"])
            .ok_or_else(|| CollabError::invalid("缺少 url"))?;
        let normalized =
            if let Some(preview_url) = open_web::maybe_rewrite_local_preview_url(raw_url) {
                preview_url
            } else if raw_url.contains("://") || raw_url.starts_with("about:") {
                raw_url.to_string()
            } else {
                format!("https://{raw_url}")
            };
        let parsed = web_preview::parse_preview_url(&normalized)
            .map_err(|e| CollabError::invalid(e))?;
        let wv = web_preview::preview_webview_checked(app, &label)
            .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
        let _guard = AutomationSessionGuard::start(app, &label, "open", Some(&normalized));
        let prev_finished = web_preview::last_page_load_finished_ms(&label);
        let prev_seq = web_preview::page_load_seq(&label);
        wv.navigate(parsed)
            .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
        if wait && wait_for_webview_ready(&wv, &label, prev_finished, prev_seq, timeout_ms, start_gen).await {
            return Err(cancelled_error());
        }
        if current_cancel_generation(&label) != start_gen {
            return Err(cancelled_error());
        }
        web_preview::set_active_preview_label(&label);
        let (url, title, ready, _) = read_basic_state(&wv).await;
        let mut out = json!({
            "opened": true,
            "label": label,
            "url": url,
            "title": title,
            "readyState": ready,
            "elapsedMs": started.elapsed().as_millis() as u64,
        });
        if with_snapshot {
            if current_cancel_generation(&label) != start_gen {
                return Err(cancelled_error());
            }
            if let Ok(snap) = call_runtime(
                &wv,
                "snapshot",
                &json!({ "interactive": true, "viewport": true, "summary": true, "maxNodes": 140, "maxChars": 16000 }),
                5000,
            )
            .await
            {
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("snapshot".to_string(), snap);
                }
            }
        }
        return Ok(out);
    }

    // 派发前先记录已有标签页快照，避免在新标签尚未建好时误匹配旧的活跃标签页
    let prev_tabs = web_preview::list_preview_tabs(app);
    let prev_labels: HashSet<String> = prev_tabs.iter().map(|t| t.label.clone()).collect();
    let prev_urls: HashMap<String, String> = prev_tabs
        .iter()
        .map(|t| (t.label.clone(), t.url.clone()))
        .collect();
    let prev_finished: HashMap<String, u64> = prev_tabs
        .iter()
        .map(|t| (t.label.clone(), web_preview::last_page_load_finished_ms(&t.label)))
        .collect();
    let reload_requested = bool_field(body, &["reload"], false);

    // 走 open_web::dispatch 让 Wise 主窗口创建或聚焦对应标签页
    let mut dispatch_body = body.clone();
    if let Some(obj) = dispatch_body.as_object_mut() {
        obj.entry("focus".to_string()).or_insert(Value::Bool(true));
    }
    let dispatched = open_web::dispatch(app, &dispatch_body)?;
    let requested_url = dispatched
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if !wait {
        return Ok(dispatched);
    }

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut matched_label: Option<String> = None;

    while Instant::now() < deadline {
        if current_global_cancel_generation() != start_global_gen {
            return Err(cancelled_error());
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let tabs = web_preview::list_preview_tabs(app);
        // 1) 优先匹配本次 dispatch 新建出的标签页
        let candidate = tabs
            .iter()
            .find(|t| !prev_labels.contains(&t.label) && !t.url.starts_with("about:blank"))
            // 2) 其次匹配域名/URL 与目标一致的已有标签页（若有 reload 则等待刷新完成）
            .or_else(|| {
                tabs.iter().find(|t| {
                    if !url_host_matches(&t.url, &requested_url) {
                        return false;
                    }
                    if reload_requested {
                        let prev = prev_finished.get(&t.label).copied().unwrap_or(0);
                        web_preview::last_page_load_finished_ms(&t.label) > prev || elapsed_ms >= 800
                    } else {
                        true
                    }
                })
            })
            // 3) 兜底：若目标发生跨域重定向，匹配 URL 已变化的活跃标签页（至少等待 350ms 给前端建表）
            .or_else(|| {
                if elapsed_ms < 350 {
                    return None;
                }
                tabs.iter().find(|t| {
                    t.active
                        && !t.url.starts_with("about:blank")
                        && prev_urls.get(&t.label).map(String::as_str) != Some(t.url.as_str())
                })
            });

        if let Some(found) = candidate {
            matched_label = Some(found.label.clone());
            if let Ok(wv) = web_preview::preview_webview_checked(app, &found.label) {
                let (url, title, ready, has_body) = read_basic_state(&wv).await;
                if is_page_usable(&url, &ready, found.loading, has_body, elapsed_ms) {
                    if current_global_cancel_generation() != start_global_gen {
                        return Err(cancelled_error());
                    }
                    web_preview::set_active_preview_label(&found.label);
                    let mut out = json!({
                        "opened": true,
                        "label": found.label,
                        "url": url,
                        "title": title,
                        "readyState": ready,
                        "elapsedMs": started.elapsed().as_millis() as u64,
                    });
                    if with_snapshot {
                        if let Ok(snap) = call_runtime(
                            &wv,
                            "snapshot",
                            &json!({ "interactive": true, "viewport": true, "summary": true, "maxNodes": 140, "maxChars": 16000 }),
                            5000,
                        )
                        .await
                        {
                            if let Some(obj) = out.as_object_mut() {
                                obj.insert("snapshot".to_string(), snap);
                            }
                        }
                    }
                    return Ok(out);
                }
            }
        }
        web_preview::wait_state_change_or_timeout(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
    }

    if current_global_cancel_generation() != start_global_gen {
        return Err(cancelled_error());
    }

    if let Some(label) = matched_label {
        if let Ok(wv) = web_preview::preview_webview_checked(app, &label) {
            web_preview::set_active_preview_label(&label);
            let (url, title, ready, _) = read_basic_state(&wv).await;
            return Ok(json!({
                "opened": true,
                "label": label,
                "url": url,
                "title": title,
                "readyState": ready,
                "timedOutWaitingLoad": true,
                "elapsedMs": started.elapsed().as_millis() as u64,
            }));
        }
    }

    Ok(dispatched)
}

async fn read_basic_state(wv: &tauri::Webview) -> (String, String, String, bool) {
    if let Ok(val) = eval_webview_json(
        wv,
        "JSON.stringify({url:location.href,title:document.title||'',readyState:document.readyState,hasBody:Boolean(document.body&&document.body.childElementCount>0)})",
        1500,
    )
    .await
    {
        let url = val.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        let title = val.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let ready = val.get("readyState").and_then(Value::as_str).unwrap_or("").to_string();
        let has_body = val.get("hasBody").and_then(Value::as_bool).unwrap_or(false);
        if !url.is_empty() {
            return (url, title, ready, has_body);
        }
    }
    let fallback_url = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default();
    (fallback_url, String::new(), String::new(), false)
}

async fn wait_for_webview_ready(
    wv: &tauri::Webview,
    label: &str,
    prev_finished_ms: u64,
    prev_seq: u64,
    timeout_ms: u64,
    start_gen: u64,
) -> bool {
    if current_cancel_generation(label) != start_gen {
        return true;
    }
    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms);
    // 事件驱动等待原生导航启动（收到 page-load 事件立即唤醒，无需干等 80ms）
    web_preview::wait_state_change_or_timeout(Duration::from_millis(80)).await;
    while Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return true;
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let finished = web_preview::last_page_load_finished_ms(label) > prev_finished_ms;
        let seq_bumped = web_preview::page_load_seq(label) != prev_seq;
        if finished || (seq_bumped && elapsed_ms >= 350) {
            let (url, _, ready, has_body) = read_basic_state(wv).await;
            if is_page_usable(&url, &ready, !finished, has_body, elapsed_ms) {
                return current_cancel_generation(label) != start_gen;
            }
        }
        web_preview::wait_state_change_or_timeout(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
    }
    current_cancel_generation(label) != start_gen
}

/// 当 click / fill --enter / press Enter 触发 `target="_blank"` 或 `window.open` 开新标签页时，
/// 自动等待新标签页就绪并把新标签页的 `label` / `url` / `title` 返回给调用方，避免 AI 迷失在旧标签页。
async fn maybe_follow_new_tab(
    app: &AppHandle,
    source_label: &str,
    prev_nw_seq: u64,
    prev_labels: &HashSet<String>,
    may_open_new_tab: bool,
    start_gen: u64,
    mut res: Value,
) -> CResult<Value> {
    if current_cancel_generation(source_label) != start_gen {
        return Err(cancelled_error());
    }
    let mut triggered = web_preview::current_new_window_seq() > prev_nw_seq;
    if !triggered && may_open_new_tab {
        let probe_deadline = Instant::now() + Duration::from_millis(180);
        while Instant::now() < probe_deadline {
            if current_cancel_generation(source_label) != start_gen {
                return Err(cancelled_error());
            }
            if web_preview::current_new_window_seq() > prev_nw_seq {
                triggered = true;
                break;
            }
            web_preview::wait_state_change_or_timeout(Duration::from_millis(20)).await;
        }
    }
    if !triggered {
        return Ok(res);
    }

    let started = Instant::now();
    let deadline = started + Duration::from_millis(6_000);
    let mut new_label: Option<String> = None;

    while Instant::now() < deadline {
        if current_cancel_generation(source_label) != start_gen {
            return Err(cancelled_error());
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let tabs = web_preview::list_preview_tabs(app);
        if let Some(found) = tabs
            .iter()
            .find(|t| !prev_labels.contains(&t.label) && !t.url.starts_with("about:blank"))
        {
            new_label = Some(found.label.clone());
            if let Ok(wv) = web_preview::preview_webview_checked(app, &found.label) {
                let (url, title, ready, has_body) = read_basic_state(&wv).await;
                if is_page_usable(&url, &ready, found.loading, has_body, elapsed_ms) {
                    web_preview::set_active_preview_label(&found.label);
                    if let Some(obj) = res.as_object_mut() {
                        obj.insert("openedNewTab".to_string(), json!(true));
                        obj.insert("previousLabel".to_string(), json!(source_label));
                        obj.insert("label".to_string(), json!(found.label));
                        obj.insert("url".to_string(), json!(url));
                        obj.insert("title".to_string(), json!(title));
                        obj.insert("readyState".to_string(), json!(ready));
                    }
                    return Ok(res);
                }
            }
        }
        web_preview::wait_state_change_or_timeout(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
    }

    if current_cancel_generation(source_label) != start_gen {
        return Err(cancelled_error());
    }

    if let Some(lbl) = new_label {
        if let Ok(wv) = web_preview::preview_webview_checked(app, &lbl) {
            web_preview::set_active_preview_label(&lbl);
            let (url, title, ready, _) = read_basic_state(&wv).await;
            if let Some(obj) = res.as_object_mut() {
                obj.insert("openedNewTab".to_string(), json!(true));
                obj.insert("previousLabel".to_string(), json!(source_label));
                obj.insert("label".to_string(), json!(lbl));
                obj.insert("url".to_string(), json!(url));
                obj.insert("title".to_string(), json!(title));
                obj.insert("readyState".to_string(), json!(ready));
            }
        }
    }
    Ok(res)
}

fn resolve_auto_wait_ms(body: &Value, default_ms: u64) -> u64 {
    if bool_field(body, &["noWait", "no_wait"], false) {
        return 0;
    }
    if let Some(explicit) = body
        .get("waitMs")
        .or_else(|| body.get("wait"))
        .and_then(Value::as_u64)
    {
        return explicit.min(30_000);
    }
    if str_field(body, &["target", "selector", "from", "to"]).is_some()
        || body.get("fields").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false)
    {
        default_ms
    } else {
        0
    }
}

/// 零额外开销的智能自动等待：先直接尝试执行（元素已就绪时仅 1 次 IPC）；
/// 仅当返回 `notFound: true` 时在 `wait_ms` 窗口内自动轮询重试，消除动态弹窗/SPA 渲染竞态。
async fn call_runtime_with_auto_wait(
    wv: &tauri::Webview,
    label: &str,
    method: &str,
    args: &Value,
    timeout_ms: u64,
    wait_ms: u64,
) -> CResult<Value> {
    let first = call_runtime(wv, method, args, timeout_ms)
        .await
        .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
    let is_not_found = first.get("ok").and_then(Value::as_bool) == Some(false)
        && first.get("notFound").and_then(Value::as_bool) == Some(true);
    if !is_not_found || wait_ms == 0 {
        return Ok(first);
    }

    let start_gen = current_cancel_generation(label);
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    let mut last = first;
    while Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return Err(CollabError::new(
                codes::INVALID_STATE,
                "用户已接管内置浏览器控制权",
            ));
        }
        tokio::time::sleep(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
        match call_runtime(wv, method, args, timeout_ms.min(2500)).await {
            Ok(res) => {
                let still_not_found = res.get("ok").and_then(Value::as_bool) == Some(false)
                    && res.get("notFound").and_then(Value::as_bool) == Some(true);
                last = res;
                if !still_not_found {
                    return Ok(last);
                }
            }
            Err(_) => {}
        }
    }
    Ok(last)
}

/// 若同标签页点击/提交触发了整页导航、SPA 路由跳转（pushState/hash）或异步 window.open，
/// 自动等待目标页面达到可用态再返回，避免 `--snapshot` 或后续 batch 步骤读到旧页面，且不卡死 SPA 路由。
async fn maybe_wait_same_tab_nav(
    app: &AppHandle,
    wv: &tauri::Webview,
    label: &str,
    prev_nw_seq: u64,
    prev_labels: &HashSet<String>,
    prev_seq: u64,
    prev_finished: u64,
    prev_url: &str,
    start_gen: u64,
    mut out: Value,
) -> CResult<Value> {
    if current_cancel_generation(label) != start_gen {
        return Err(cancelled_error());
    }
    if out.get("openedNewTab").and_then(Value::as_bool) == Some(true) {
        return Ok(out);
    }
    let mut seq_bumped = web_preview::page_load_seq(label) != prev_seq;
    let mut finished = web_preview::last_page_load_finished_ms(label) > prev_finished;
    let mut url_changed = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default() != prev_url;
    let mut new_tab_triggered = prev_nw_seq > 0 && web_preview::current_new_window_seq() > prev_nw_seq;
    if !seq_bumped && !finished && !url_changed && !new_tab_triggered {
        web_preview::wait_state_change_or_timeout(Duration::from_millis(60)).await;
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        seq_bumped = web_preview::page_load_seq(label) != prev_seq;
        finished = web_preview::last_page_load_finished_ms(label) > prev_finished;
        url_changed = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default() != prev_url;
        new_tab_triggered = prev_nw_seq > 0 && web_preview::current_new_window_seq() > prev_nw_seq;
        // 兜底检测 SPA pushState/hashchange：部分场景 WKWebView::url() 更新滞后于 JS location.href
        if !seq_bumped && !finished && !url_changed && !new_tab_triggered && !prev_url.is_empty() {
            if let Ok(Value::String(js_url)) =
                eval_webview_json(wv, "JSON.stringify(location.href)", 400).await
            {
                if !js_url.is_empty() && js_url != prev_url {
                    url_changed = true;
                }
            }
        }
    }
    if new_tab_triggered {
        return maybe_follow_new_tab(app, label, prev_nw_seq, prev_labels, false, start_gen, out).await;
    }
    if !seq_bumped && !finished && !url_changed {
        return Ok(out);
    }
    let is_spa_nav = !seq_bumped && !finished && url_changed;
    if is_spa_nav {
        if wait_for_spa_content_settled(wv, label, start_gen, 1_200).await {
            return Err(cancelled_error());
        }
    } else if wait_for_webview_ready(wv, label, prev_finished, prev_seq, 6_000, start_gen).await {
        return Err(cancelled_error());
    }
    let (url, title, ready, _) = read_basic_state(wv).await;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("navigated".to_string(), json!(true));
        if is_spa_nav {
            obj.insert("spaNavigated".to_string(), json!(true));
        }
        obj.insert("url".to_string(), json!(url));
        obj.insert("title".to_string(), json!(title));
        obj.insert("readyState".to_string(), json!(ready));
    }
    Ok(out)
}

/// SPA 详情页/结果页快速内容就绪等待：避免刚跳完还处在骨架屏/加载态就截图或快照。
/// 内容已渲染时在 <30ms 内直接放行，最多等待 `max_ms`。
async fn wait_for_spa_content_settled(
    wv: &tauri::Webview,
    label: &str,
    start_gen: u64,
    max_ms: u64,
) -> bool {
    let started = Instant::now();
    let deadline = started + Duration::from_millis(max_ms);
    while Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return true;
        }
        if let Ok(val) = eval_webview_json(
            wv,
            "(function(){var p=window.__wiseProbe;var inf=p?(typeof p.getActiveInflight==='function'?p.getActiveInflight():(p.inflight||0)):0;var t=document.body?(document.body.textContent||'').trim().length:0;return JSON.stringify({t:t,inf:inf,rs:document.readyState});})()",
            800,
        )
        .await
        {
            let text_len = val.get("t").and_then(Value::as_u64).unwrap_or(0);
            let inflight = val.get("inf").and_then(Value::as_u64).unwrap_or(0);
            let rs = val.get("rs").and_then(Value::as_str).unwrap_or("");
            let elapsed = started.elapsed().as_millis() as u64;
            if (text_len >= 80 && inflight == 0) || (text_len >= 200 && elapsed >= 450) || (rs == "complete" && elapsed >= 700) {
                return false;
            }
        }
        web_preview::wait_state_change_or_timeout(Duration::from_millis(70)).await;
    }
    current_cancel_generation(label) != start_gen
}

async fn maybe_attach_post_snapshot(
    app: &AppHandle,
    fallback_label: &str,
    body: &Value,
    start_gen: u64,
    mut out: Value,
) -> CResult<Value> {
    if current_cancel_generation(fallback_label) != start_gen {
        return Err(cancelled_error());
    }
    if !bool_field(body, &["snapshot"], false) {
        return Ok(out);
    }
    let opened_new_tab = out.get("openedNewTab").and_then(Value::as_bool) == Some(true);
    let navigated = out.get("navigated").and_then(Value::as_bool) == Some(true);
    let target_label = out
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or(fallback_label)
        .to_string();
    let target_gen = if target_label == fallback_label {
        start_gen
    } else {
        current_cancel_generation(&target_label)
    };
    if let Ok(target_wv) = web_preview::preview_webview_checked(app, &target_label) {
        if opened_new_tab || navigated {
            if wait_for_spa_content_settled(&target_wv, &target_label, target_gen, 1200).await {
                return Err(cancelled_error());
            }
        } else {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if current_cancel_generation(fallback_label) != start_gen {
            return Err(cancelled_error());
        }
        if let Ok(snap) = call_runtime(
            &target_wv,
            "snapshot",
            &json!({ "interactive": true, "viewport": true, "summary": true, "maxNodes": 140, "maxChars": 16000 }),
            4000,
        )
        .await
        {
            if let Some(obj) = out.as_object_mut() {
                obj.insert("snapshot".to_string(), snap);
            }
        }
    }
    Ok(out)
}

async fn run_single_action(
    app: &AppHandle,
    label: &str,
    wv: &tauri::Webview,
    action: &str,
    body: &Value,
    default_auto_wait_ms: u64,
) -> CResult<Value> {
    let start_gen = current_cancel_generation(label);
    let timeout_ms = u64_field(body, &["timeoutMs", "timeout"], DEFAULT_EVAL_TIMEOUT_MS)
        .clamp(500, 60_000);
    let auto_wait_ms = resolve_auto_wait_ms(body, default_auto_wait_ms);
    match action {
        "inspect" => {
            let mut opts = body.clone();
            if let Some(obj) = opts.as_object_mut() {
                obj.entry("interactive".to_string()).or_insert(Value::Bool(true));
                obj.entry("viewport".to_string()).or_insert(Value::Bool(true));
                obj.entry("summary".to_string()).or_insert(Value::Bool(true));
                obj.entry("maxNodes".to_string()).or_insert(json!(140));
                obj.entry("maxChars".to_string()).or_insert(json!(16000));
            }
            let res = call_runtime(wv, "snapshot", &opts, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "extract" => {
            let res = call_runtime(wv, "extract", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "fill-form" | "fillform" | "fill_form" => {
            let payload = if body.get("fields").is_some() {
                body.clone()
            } else {
                json!({ "fields": body })
            };
            let has_submit = payload.get("submit").map(|v| match v {
                Value::Bool(b) => *b,
                Value::String(s) => !s.trim().is_empty(),
                _ => false,
            }).unwrap_or(false);
            let prev_nw_seq = if has_submit { web_preview::current_new_window_seq() } else { 0 };
            let prev_seq = if has_submit { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if has_submit { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if has_submit {
                wv.url().map(|u| u.as_str().to_string()).unwrap_or_default()
            } else {
                String::new()
            };
            let prev_labels: HashSet<String> = if has_submit {
                web_preview::list_preview_tabs(app)
                    .into_iter()
                    .map(|t| t.label)
                    .collect()
            } else {
                HashSet::new()
            };
            let form_wait = resolve_auto_wait_ms(&payload, default_auto_wait_ms);
            let res = call_runtime_with_auto_wait(wv, label, "fillForm", &payload, timeout_ms, form_wait).await?;
            let checked = check_runtime_ok(res, label)?;
            let settled = if has_submit && checked.get("submitted").and_then(Value::as_bool) == Some(true) {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, &prev_labels, may_open, start_gen, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, prev_nw_seq, &prev_labels, prev_seq, prev_finished, &prev_url, start_gen, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, settled).await
        }
        "snapshot" => {
            let res = call_runtime(wv, "snapshot", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "click" => {
            let prev_nw_seq = web_preview::current_new_window_seq();
            let prev_seq = web_preview::page_load_seq(label);
            let prev_finished = web_preview::last_page_load_finished_ms(label);
            let prev_url = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default();
            let prev_labels: HashSet<String> = web_preview::list_preview_tabs(app)
                .into_iter()
                .map(|t| t.label)
                .collect();
            let force_native = bool_field(body, &["native"], false);
            let right = bool_field(body, &["right"], false);
            let double = bool_field(body, &["double"], false);

            let checked = if force_native {
                let mut dry_body = body.clone();
                if let Some(obj) = dry_body.as_object_mut() {
                    obj.insert("dryRun".to_string(), Value::Bool(true));
                }
                let res = call_runtime_with_auto_wait(wv, label, "click", &dry_body, timeout_ms, auto_wait_ms).await?;
                let mut located = check_runtime_ok(res, label)?;
                let x = located.get("x").and_then(Value::as_f64).ok_or_else(|| {
                    CollabError::new(codes::INVALID_STATE, "未能计算目标坐标以执行原生点击")
                })?;
                let y = located.get("y").and_then(Value::as_f64).ok_or_else(|| {
                    CollabError::new(codes::INVALID_STATE, "未能计算目标坐标以执行原生点击")
                })?;
                native_click_webview(wv, x, y, right, double)
                    .await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                if let Some(obj) = located.as_object_mut() {
                    obj.insert("native".to_string(), Value::Bool(true));
                }
                located
            } else {
                let res = call_runtime_with_auto_wait(wv, label, "click", body, timeout_ms, auto_wait_ms).await?;
                let mut clicked = check_runtime_ok(res, label)?;
                // 命中跨域 <iframe> 时自动无缝回退为 AppKit 原生点击（isTrusted=true + 跨源穿透）
                if clicked.get("crossOriginIframe").and_then(Value::as_bool) == Some(true) {
                    if let (Some(x), Some(y)) = (
                        clicked.get("x").and_then(Value::as_f64),
                        clicked.get("y").and_then(Value::as_f64),
                    ) {
                        native_click_webview(wv, x, y, right, double)
                            .await
                            .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                        if let Some(obj) = clicked.as_object_mut() {
                            obj.insert("native".to_string(), Value::Bool(true));
                            obj.insert("nativeFallback".to_string(), Value::Bool(true));
                        }
                    }
                }
                clicked
            };
            let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
            let followed = maybe_follow_new_tab(app, label, prev_nw_seq, &prev_labels, may_open, start_gen, checked).await?;
            let settled = maybe_wait_same_tab_nav(app, wv, label, prev_nw_seq, &prev_labels, prev_seq, prev_finished, &prev_url, start_gen, followed).await?;
            maybe_attach_post_snapshot(app, label, body, start_gen, settled).await
        }
        "fill" => {
            let enter = bool_field(body, &["enter"], false);
            let prev_nw_seq = if enter { web_preview::current_new_window_seq() } else { 0 };
            let prev_seq = if enter { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if enter { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if enter { wv.url().map(|u| u.as_str().to_string()).unwrap_or_default() } else { String::new() };
            let prev_labels: HashSet<String> = if enter {
                web_preview::list_preview_tabs(app)
                    .into_iter()
                    .map(|t| t.label)
                    .collect()
            } else {
                HashSet::new()
            };
            let res = call_runtime_with_auto_wait(wv, label, "fill", body, timeout_ms, auto_wait_ms).await?;
            let checked = check_runtime_ok(res, label)?;
            let settled = if enter {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, &prev_labels, may_open, start_gen, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, prev_nw_seq, &prev_labels, prev_seq, prev_finished, &prev_url, start_gen, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, settled).await
        }
        "type" => {
            let mut patched = body.clone();
            if let Some(obj) = patched.as_object_mut() {
                if !obj.contains_key("value") {
                    if let Some(t) = obj.get("text").cloned() {
                        obj.insert("value".to_string(), t);
                    }
                }
                obj.entry("append".to_string()).or_insert(Value::Bool(true));
            }
            let res = call_runtime_with_auto_wait(wv, label, "fill", &patched, timeout_ms, auto_wait_ms).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, checked).await
        }
        "select" => {
            let res = call_runtime_with_auto_wait(wv, label, "select", body, timeout_ms, auto_wait_ms).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, checked).await
        }
        "press" | "key" => {
            let raw_key = str_field(body, &["key"])
                .ok_or_else(|| CollabError::invalid("press 需要 key 参数"))?;
            let is_enter = raw_key.eq_ignore_ascii_case("enter")
                || raw_key.eq_ignore_ascii_case("return");
            let force_native = bool_field(body, &["native"], false);
            let prev_nw_seq = if is_enter { web_preview::current_new_window_seq() } else { 0 };
            let prev_seq = if is_enter { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if is_enter { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if is_enter {
                wv.url().map(|u| u.as_str().to_string()).unwrap_or_default()
            } else {
                String::new()
            };
            let prev_labels: HashSet<String> = if is_enter {
                web_preview::list_preview_tabs(app)
                    .into_iter()
                    .map(|t| t.label)
                    .collect()
            } else {
                HashSet::new()
            };
            let checked = if force_native {
                let mut dry_body = body.clone();
                if let Some(obj) = dry_body.as_object_mut() {
                    obj.insert("dryRun".to_string(), Value::Bool(true));
                }
                let mut meta_out = if str_field(body, &["target"]).is_some() {
                    let res = call_runtime_with_auto_wait(wv, label, "press", &dry_body, timeout_ms, auto_wait_ms).await?;
                    check_runtime_ok(res, label)?
                } else {
                    json!({ "ok": true, "label": label, "key": raw_key })
                };
                native_key_webview(
                    wv,
                    raw_key,
                    bool_field(body, &["ctrl"], false),
                    bool_field(body, &["meta"], false),
                    bool_field(body, &["alt"], false),
                    bool_field(body, &["shift"], false),
                )
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                if let Some(obj) = meta_out.as_object_mut() {
                    obj.insert("native".to_string(), Value::Bool(true));
                }
                meta_out
            } else {
                let res = call_runtime_with_auto_wait(wv, label, "press", body, timeout_ms, auto_wait_ms).await?;
                check_runtime_ok(res, label)?
            };
            let settled = if is_enter {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, &prev_labels, may_open, start_gen, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, prev_nw_seq, &prev_labels, prev_seq, prev_finished, &prev_url, start_gen, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, settled).await
        }
        "hover" => {
            let res = call_runtime_with_auto_wait(wv, label, "hover", body, timeout_ms, auto_wait_ms).await?;
            let mut checked = check_runtime_ok(res, label)?;
            // 同步派发 macOS 原生 MouseMoved，真正触发 WebKit CSS `:hover` 伪类下拉菜单与浮层
            if let (Some(x), Some(y)) = (
                checked.get("x").and_then(Value::as_f64),
                checked.get("y").and_then(Value::as_f64),
            ) {
                if native_hover_webview(wv, x, y).await.is_ok() {
                    if let Some(obj) = checked.as_object_mut() {
                        obj.insert("nativeHover".to_string(), Value::Bool(true));
                    }
                }
            }
            maybe_attach_post_snapshot(app, label, body, start_gen, checked).await
        }
        "scroll" => {
            let res = call_runtime_with_auto_wait(wv, label, "scroll", body, timeout_ms, auto_wait_ms).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, checked).await
        }
        "drag" => {
            let res = call_runtime_with_auto_wait(wv, label, "drag", body, timeout_ms, auto_wait_ms).await?;
            check_runtime_ok(res, label)
        }
        "find" | "locate" => {
            let res = call_runtime(wv, "find", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "highlight" => {
            let res = call_runtime_with_auto_wait(wv, label, "highlight", body, timeout_ms, auto_wait_ms).await?;
            check_runtime_ok(res, label)
        }
        "upload" => {
            let payload = build_upload_payload(body)?;
            let res = call_runtime_with_auto_wait(wv, label, "upload", &payload, timeout_ms, auto_wait_ms).await?;
            check_runtime_ok(res, label)
        }
        "paste" => {
            let mut payload = json!({});
            if let Some(target) = str_field(body, &["target", "selector"]) {
                payload["target"] = json!(target);
            }
            if let Some(html) = str_field(body, &["html"]) {
                payload["html"] = json!(html);
            }
            if let Some(text) = str_field(body, &["text", "value"]) {
                payload["text"] = json!(text);
            }
            if bool_field(body, &["replace"], false) {
                payload["replace"] = json!(true);
            }
            if body.get("files").is_some() || str_field(body, &["image", "file", "path"]).is_some() {
                let mut file_body = body.clone();
                if let Some(img) = str_field(body, &["image"]) {
                    if let Some(obj) = file_body.as_object_mut() {
                        obj.entry("file".to_string()).or_insert_with(|| json!(img));
                    }
                }
                let upload_payload = build_upload_payload(&file_body)?;
                if let Some(files) = upload_payload.get("files") {
                    payload["files"] = files.clone();
                }
            }
            if payload.get("html").is_none()
                && payload.get("text").is_none()
                && payload.get("files").is_none()
            {
                return Err(CollabError::invalid(
                    "paste 需要提供 text、html 或 image/file 参数",
                ));
            }
            let res = call_runtime_with_auto_wait(wv, label, "paste", &payload, timeout_ms, auto_wait_ms).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, checked).await
        }
        "console" => {
            let res = call_runtime(wv, "console", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "network" => {
            let res = call_runtime(wv, "network", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "diagnostics" => {
            let res = call_runtime(wv, "diagnostics", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "storage" => {
            let res = call_runtime(wv, "storage", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "dialog" => {
            let res = call_runtime(wv, "dialog", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "cookies" => {
            let op = str_field(body, &["op", "mode"]).unwrap_or("list");
            let filter = str_field(body, &["filter", "domain"]).map(|s| s.to_ascii_lowercase());
            let all = wv
                .cookies()
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, format!("读取 Cookie 失败：{e}")))?;
            if op.eq_ignore_ascii_case("clear") {
                let mut removed = 0usize;
                for c in all {
                    let matched = match &filter {
                        Some(f) => c
                            .domain()
                            .map(|d| d.to_ascii_lowercase().contains(f))
                            .unwrap_or(false),
                        None => true,
                    };
                    if matched && wv.delete_cookie(c).is_ok() {
                        removed += 1;
                    }
                }
                return Ok(json!({ "ok": true, "label": label, "cleared": removed }));
            }
            let items: Vec<Value> = all
                .into_iter()
                .filter(|c| match &filter {
                    Some(f) => c
                        .domain()
                        .map(|d| d.to_ascii_lowercase().contains(f))
                        .unwrap_or(false)
                        || c.name().to_ascii_lowercase().contains(f),
                    None => true,
                })
                .take(200)
                .map(|c| {
                    json!({
                        "name": c.name(),
                        "domain": c.domain(),
                        "path": c.path(),
                        "secure": c.secure(),
                        "httpOnly": c.http_only(),
                        "valueLen": c.value().len(),
                    })
                })
                .collect();
            Ok(json!({ "ok": true, "label": label, "count": items.len(), "cookies": items }))
        }
        "get" => {
            let res = call_runtime(wv, "get", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "assert" => {
            let res = call_runtime(wv, "assert", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            let passed = res.get("passed").and_then(Value::as_bool).unwrap_or(false);
            let mut out = res;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("label".to_string(), json!(label));
            }
            if !passed {
                return Err(CollabError::new(
                    codes::INVALID_STATE,
                    format!("断言失败：{}", out),
                ));
            }
            Ok(out)
        }
        "eval" => {
            let expr = str_field(body, &["script", "expression", "expr", "code", "js"])
                .ok_or_else(|| CollabError::invalid("缺少 script/expression/expr 参数"))?;
            let job_id = format!("j{}", uuid::Uuid::new_v4().simple());
            let start_gen = current_cancel_generation(label);
            let is_async_expr = expr.contains("await ") || expr.contains("await(");
            let launch_script = if is_async_expr {
                format!(
                    "(function(){{ window.__wiseEvalJobs = window.__wiseEvalJobs || {{}}; const id = {job_json}; window.__wiseEvalJobs[id] = {{ done: false }}; (async function(){{ return ({expr}); }})().then(function(v){{ window.__wiseEvalJobs[id] = {{ done: true, ok: true, result: v === undefined ? null : v }}; }}, function(e){{ window.__wiseEvalJobs[id] = {{ done: true, ok: false, error: String(e && e.message || e) }}; }}); return JSON.stringify({{ pending: true, id: id }}); }})()",
                    job_json = serde_json::to_string(&job_id).unwrap_or_else(|_| "\"\"".to_string()),
                )
            } else {
                format!(
                    "(function(){{ try {{ const __r = (function(){{ return ({expr}); }})(); if (__r && typeof __r.then === 'function') {{ window.__wiseEvalJobs = window.__wiseEvalJobs || {{}}; const id = {job_json}; window.__wiseEvalJobs[id] = {{ done: false }}; __r.then(function(v){{ window.__wiseEvalJobs[id] = {{ done: true, ok: true, result: v === undefined ? null : v }}; }}, function(e){{ window.__wiseEvalJobs[id] = {{ done: true, ok: false, error: String(e && e.message || e) }}; }}); return JSON.stringify({{ pending: true, id: id }}); }} return JSON.stringify({{ ok: true, result: __r === undefined ? null : __r }}); }} catch (e) {{ return JSON.stringify({{ ok: false, error: String(e && e.message || e) }}); }} }})()",
                    job_json = serde_json::to_string(&job_id).unwrap_or_else(|_| "\"\"".to_string()),
                )
            };
            let first = eval_webview_json(wv, &launch_script, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            if first.get("pending").and_then(Value::as_bool) != Some(true) {
                return check_runtime_ok(first, label);
            }
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let poll_script = format!(
                "(function(){{ const m = window.__wiseEvalJobs; const j = m && m[{job_json}]; if (!j) return JSON.stringify({{ done: true, ok: false, error: '异步脚本上下文已丢失（页面可能已跳转）' }}); if (j.done) {{ delete m[{job_json}]; return JSON.stringify(j); }} return JSON.stringify({{ done: false }}); }})()",
                job_json = serde_json::to_string(&job_id).unwrap_or_else(|_| "\"\"".to_string()),
            );
            while Instant::now() < deadline {
                if current_cancel_generation(label) != start_gen {
                    return Err(CollabError::new(
                        codes::INVALID_STATE,
                        "用户已接管内置浏览器控制权",
                    ));
                }
                let polled = eval_webview_json(wv, &poll_script, 2000)
                    .await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                if polled.get("done").and_then(Value::as_bool) == Some(true) {
                    return check_runtime_ok(polled, label);
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
            Err(CollabError::new(
                codes::INVALID_STATE,
                format!("异步脚本执行超时（>{timeout_ms}ms）"),
            ))
        }
        "wait" => {
            let start_gen = current_cancel_generation(label);
            if let Some(ms) = body.get("ms").and_then(Value::as_u64) {
                let clamped = ms.min(30_000);
                let deadline = Instant::now() + Duration::from_millis(clamped);
                while Instant::now() < deadline {
                    if current_cancel_generation(label) != start_gen {
                        return Err(CollabError::new(
                            codes::INVALID_STATE,
                            "用户已接管内置浏览器控制权",
                        ));
                    }
                    let remain = deadline.saturating_duration_since(Instant::now());
                    tokio::time::sleep(remain.min(Duration::from_millis(60))).await;
                }
                return Ok(json!({ "waited": true, "ms": clamped, "label": label }));
            }
            let is_idle_wait = bool_field(body, &["idle", "networkIdle"], false);
            let default_timeout = if is_idle_wait {
                DEFAULT_IDLE_WAIT_TIMEOUT_MS
            } else {
                DEFAULT_WAIT_TIMEOUT_MS
            };
            let wait_timeout =
                u64_field(body, &["timeoutMs", "timeout"], default_timeout)
                    .clamp(200, 60_000);
            let deadline = Instant::now() + Duration::from_millis(wait_timeout);
            let started = Instant::now();
            let mut last_ready_state = String::new();
            while Instant::now() < deadline {
                if current_cancel_generation(label) != start_gen {
                    return Err(CollabError::new(
                        codes::INVALID_STATE,
                        "用户已接管内置浏览器控制权",
                    ));
                }
                let mut check_body = body.clone();
                if let Some(obj) = check_body.as_object_mut() {
                    obj.insert("elapsedMs".to_string(), json!(started.elapsed().as_millis() as u64));
                }
                if let Ok(res) = call_runtime(wv, "checkWait", &check_body, 2000).await {
                    if res.get("userCancelled").and_then(Value::as_bool) == Some(true) {
                        bump_cancel_generation(label);
                        web_preview::emit_automation_state(app, label, false, "idle", None);
                        return Err(cancelled_error());
                    }
                    if let Some(rs) = res.get("readyState").and_then(Value::as_str) {
                        last_ready_state = rs.to_string();
                    }
                    if res.get("done").and_then(Value::as_bool) == Some(true) {
                        return Ok(json!({
                            "waited": true,
                            "settled": true,
                            "label": label,
                            "elapsedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                tokio::time::sleep(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
            }
            // wait --idle 兜底：若页面已达到 interactive/complete，仅后台广告或长轮询未静默，
            // 直接软完成返回，避免报错迫使 Agent 反复重试浪费轮次。
            if is_idle_wait && (last_ready_state == "complete" || last_ready_state == "interactive") {
                return Ok(json!({
                    "waited": true,
                    "settled": false,
                    "readyState": last_ready_state,
                    "label": label,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }));
            }
            Err(CollabError::new(
                codes::INVALID_STATE,
                format!("等待条件超时（>{wait_timeout}ms）"),
            ))
        }
        "screenshot" => {
            let som = bool_field(body, &["som"], false);
            let explicit_png = bool_field(body, &["png"], false)
                || str_field(body, &["format"])
                    .map(|f| f.eq_ignore_ascii_case("png"))
                    .unwrap_or(false);
            let explicit_jpeg = bool_field(body, &["jpeg", "jpg"], false)
                || str_field(body, &["format"])
                    .map(|f| f.eq_ignore_ascii_case("jpeg") || f.eq_ignore_ascii_case("jpg"))
                    .unwrap_or(false);
            // SoM 截图默认走高压缩比 JPEG（除非显式要求 PNG），文件直降 15-30x，大幅加速多模态读图
            let is_jpeg = explicit_jpeg || (som && !explicit_png);
            let quality = body
                .get("quality")
                .and_then(Value::as_f64)
                .map(|q| if q > 1.0 { q / 100.0 } else { q })
                .unwrap_or(if som { 0.78 } else { 0.82 });
            let full_res = bool_field(body, &["fullRes", "full_res", "retina"], false);
            let max_width_px = if full_res {
                None
            } else {
                Some(
                    body.get("maxWidth")
                        .and_then(Value::as_f64)
                        .unwrap_or(DEFAULT_SCREENSHOT_MAX_PX),
                )
            };
            let out_path = resolve_screenshot_path(str_field(body, &["out", "path"]), is_jpeg)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;

            // 支持按元素裁剪截图（`--selector @e3` / `target`）
            let crop_rect: Option<(f64, f64, f64, f64)> = if let Some(sel) =
                str_field(body, &["selector", "target"])
            {
                let rect_res = call_runtime(
                    wv,
                    "get",
                    &json!({ "kind": "rect", "target": sel }),
                    3000,
                )
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                let rect_res = check_runtime_ok(rect_res, label)?;
                let v = rect_res.get("value");
                match (
                    v.and_then(|r| r.get("x")).and_then(Value::as_f64),
                    v.and_then(|r| r.get("y")).and_then(Value::as_f64),
                    v.and_then(|r| r.get("width")).and_then(Value::as_f64),
                    v.and_then(|r| r.get("height")).and_then(Value::as_f64),
                ) {
                    (Some(x), Some(y), Some(w), Some(h)) if w >= 1.0 && h >= 1.0 => {
                        Some((x, y, w, h))
                    }
                    _ => {
                        return Err(CollabError::new(
                            codes::INVALID_STATE,
                            format!("目标元素尺寸无效，无法裁剪截图：{sel}"),
                        ))
                    }
                }
            } else {
                None
            };

            // 单次 IPC 隐藏 FX 并按需渲染 SoM 角标（同时取回可见 @eN 索引表，免去额外 snapshot 轮次）
            let mut som_tree: Option<String> = None;
            let mut som_count: Option<u64> = None;
            if som {
                if let Ok(som_res) = call_runtime(
                    wv,
                    "som",
                    &json!({ "show": true, "hideFx": true, "refresh": true }),
                    3000,
                )
                .await
                {
                    som_count = som_res.get("count").and_then(Value::as_u64);
                    som_tree = som_res
                        .get("tree")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                }
                tokio::time::sleep(Duration::from_millis(16)).await;
            } else {
                let _ = wv.eval("window.__wiseAuto&&window.__wiseAuto.fx&&window.__wiseAuto.fx.hide()");
            }

            let captured =
                capture_native_screenshot(wv, is_jpeg, quality, crop_rect, max_width_px).await;

            // 截图完成后异步清理 SoM 角标与恢复 FX，不阻塞返回
            if som {
                let _ = wv.eval("window.__wiseAuto&&window.__wiseAuto.som&&window.__wiseAuto.som({show:false,showFx:true})");
            } else {
                let _ = wv.eval("window.__wiseAuto&&window.__wiseAuto.fx&&window.__wiseAuto.fx.show()");
            }

            let (bytes, width, height) =
                captured.map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            std::fs::write(&out_path, &bytes)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, format!("写入截图文件失败：{e}")))?;
            let mut out = json!({
                "label": label,
                "path": out_path.to_string_lossy(),
                "width": width,
                "height": height,
                "bytes": bytes.len(),
                "format": if is_jpeg { "jpeg" } else { "png" },
                "som": som,
                "cropped": crop_rect.is_some(),
            });
            if let Some(count) = som_count {
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("somCount".to_string(), json!(count));
                }
            }
            if let Some(tree) = som_tree {
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("tree".to_string(), json!(tree));
                }
            }
            Ok(out)
        }
        "back" | "forward" | "reload" => {
            let prev_seq = web_preview::page_load_seq(label);
            let prev_finished = web_preview::last_page_load_finished_ms(label);
            let prev_url = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default();
            let js = match action {
                "back" => "history.back()",
                "forward" => "history.forward()",
                _ => "location.reload()",
            };
            wv.eval(js)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
            let wait = bool_field(body, &["wait"], true);
            let mut out = json!({ "ok": true, "label": label, "action": action });
            if wait {
                let nav_timeout = u64_field(body, &["timeoutMs", "timeout"], 6_000).clamp(500, 30_000);
                if action == "reload" {
                    if wait_for_webview_ready(wv, label, prev_finished, prev_seq, nav_timeout, start_gen).await {
                        return Err(cancelled_error());
                    }
                    let (url, title, ready, _) = read_basic_state(wv).await;
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("navigated".to_string(), json!(true));
                        obj.insert("url".to_string(), json!(url));
                        obj.insert("title".to_string(), json!(title));
                        obj.insert("readyState".to_string(), json!(ready));
                    }
                } else {
                    let empty_labels = HashSet::new();
                    out = maybe_wait_same_tab_nav(app, wv, label, 0, &empty_labels, prev_seq, prev_finished, &prev_url, start_gen, out).await?;
                    if out.get("url").is_none() {
                        let (url, title, ready, _) = read_basic_state(wv).await;
                        if let Some(obj) = out.as_object_mut() {
                            obj.insert("url".to_string(), json!(url));
                            obj.insert("title".to_string(), json!(title));
                            obj.insert("readyState".to_string(), json!(ready));
                        }
                    }
                }
            }
            maybe_attach_post_snapshot(app, label, body, start_gen, out).await
        }
        "close" => {
            web_preview::emit_close_tab(app, label);
            web_preview::web_preview_close(app.clone(), label.to_string())
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            Ok(json!({ "closed": true, "label": label }))
        }
        "switch" | "focus" => {
            web_preview::web_preview_focus(app.clone(), label.to_string())
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            let url = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default();
            Ok(json!({ "ok": true, "label": label, "url": url, "action": "switch" }))
        }
        other => Err(CollabError::invalid(format!("未知的内置浏览器命令：{other}"))),
    }
}

fn check_runtime_ok(mut res: Value, label: &str) -> CResult<Value> {
    if res.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("页面操作失败");
        return Err(CollabError::new(codes::INVALID_STATE, msg));
    }
    if let Some(obj) = res.as_object_mut() {
        obj.insert("label".to_string(), json!(label));
    }
    Ok(res)
}

fn describe_action_detail(action: &str, body: &Value) -> Option<String> {
    match action {
        "click" | "hover" | "fill" | "type" | "select" | "highlight" => {
            str_field(body, &["target"]).map(str::to_string)
        }
        "upload" => str_field(body, &["target", "file", "path"]).map(str::to_string),
        "paste" => str_field(body, &["target", "image", "file"]).map(str::to_string),
        "drag" => str_field(body, &["from"]).map(str::to_string),
        "find" | "locate" => str_field(body, &["query", "text", "role"]).map(str::to_string),
        "press" | "key" => str_field(body, &["key"]).map(str::to_string),
        "scroll" => str_field(body, &["target", "direction"]).map(str::to_string),
        "get" => str_field(body, &["kind"]).map(str::to_string),
        "extract" => str_field(body, &["kind"]).map(str::to_string).or_else(|| Some("cards".to_string())),
        "fill-form" | "fillform" | "fill_form" => Some("批量填表".to_string()),
        "wait" => {
            if bool_field(body, &["idle", "networkIdle"], false) {
                Some("网络空闲".to_string())
            } else {
                str_field(body, &["target", "text", "url"]).map(str::to_string)
            }
        }
        "open" => str_field(body, &["url"]).map(str::to_string),
        _ => None,
    }
}

/// 判断某个 batch 步骤是否为纯页面内 DOM 动作（无导航/新标签/截图/后置快照/原生事件/可选容错），
/// 连续 >= 2 个此类步骤可合并为单次 `runDomBatch` IPC 调用执行，大幅降低往返开销。
fn is_coalescable_dom_step(action: &str, step_body: &Value) -> bool {
    if bool_field(step_body, &["snapshot"], false)
        || bool_field(step_body, &["optional"], false)
        || target_tab_arg(step_body).is_some()
    {
        return false;
    }
    if step_body
        .get("waitMs")
        .or_else(|| step_body.get("wait"))
        .and_then(Value::as_u64)
        .map(|ms| ms > 0)
        .unwrap_or(false)
    {
        return false;
    }
    if u64_field(step_body, &["retries", "retry"], 0) > 0
        || u64_field(step_body, &["delayMs", "waitAfterMs"], 0) > 0
    {
        return false;
    }
    match action {
        "fill" => !bool_field(step_body, &["enter"], false),
        "type" | "select" | "scroll" | "highlight" => true,
        // hover 需走 macOS 原生 MouseMoved 激活 CSS :hover 菜单，不合并进纯 JS runDomBatch
        "press" | "key" => {
            !bool_field(step_body, &["native"], false)
                && !str_field(step_body, &["key"])
                    .map(|k| k.eq_ignore_ascii_case("enter") || k.eq_ignore_ascii_case("return"))
                    .unwrap_or(false)
        }
        _ => false,
    }
}

fn prepare_dom_batch_step(action: &str, step_body: &Value) -> Value {
    if action == "type" {
        let mut patched = step_body.clone();
        if let Some(obj) = patched.as_object_mut() {
            if !obj.contains_key("value") {
                if let Some(t) = obj.get("text").cloned() {
                    obj.insert("value".to_string(), t);
                }
            }
            obj.entry("append".to_string()).or_insert(Value::Bool(true));
        }
        json!({ "action": "fill", "args": patched })
    } else {
        json!({ "action": action, "args": step_body })
    }
}

async fn handle_batch(app: &AppHandle, body: &Value) -> CResult<Value> {
    let started = Instant::now();
    let steps = body
        .get("steps")
        .and_then(Value::as_array)
        .or_else(|| body.as_array())
        .ok_or_else(|| CollabError::invalid("batch 需要 steps 数组（或直接传 JSON 数组）"))?;
    if steps.is_empty() {
        return Err(CollabError::invalid("batch steps 不能为空"));
    }
    let normalized_steps: Vec<(String, Value)> = steps
        .iter()
        .map(normalize_batch_step)
        .collect::<CResult<Vec<_>>>()?;

    let continue_on_error = bool_field(body, &["continueOnError"], false);
    let snapshot_on_error = bool_field(body, &["snapshotOnError"], true);
    let start_global_gen = current_global_cancel_generation();
    let mut current_tab = target_tab_arg(body).map(str::to_string);
    let mut guard: Option<AutomationSessionGuard> = None;
    let mut tracked_gen: Option<(String, u64)> = None;
    let mut results: Vec<Value> = Vec::with_capacity(normalized_steps.len());
    let mut all_ok = true;
    let total = normalized_steps.len();
    let mut skip_coalesce_idx: Option<usize> = None;

    let mut idx = 0usize;
    while idx < total {
        if current_global_cancel_generation() != start_global_gen {
            all_ok = false;
            results.push(json!({
                "index": idx,
                "action": "cancelled",
                "ok": false,
                "error": "执行已取消",
            }));
            break;
        }
        if let Some((ref lbl, start_gen)) = tracked_gen {
            if current_cancel_generation(lbl) != start_gen {
                all_ok = false;
                results.push(json!({
                    "index": idx,
                    "action": "cancelled",
                    "ok": false,
                    "error": "用户已接管内置浏览器控制权",
                }));
                break;
            }
        }
        let step_started = Instant::now();
        let (ref action, ref step_body) = normalized_steps[idx];
        let is_optional = bool_field(step_body, &["optional"], false);

        if action == "open" || action == "search" {
            let mut nav_body = step_body.clone();
            if target_tab_arg(&nav_body).is_none() {
                if let Some(ref lbl) = current_tab {
                    if bool_field(&nav_body, &["sameTab", "reuseTab", "reuse"], false) {
                        if let Some(obj) = nav_body.as_object_mut() {
                            obj.insert("tab".to_string(), json!(lbl));
                        }
                    }
                }
            }
            let nav_res = if action == "search" {
                handle_search(app, &nav_body).await
            } else {
                handle_open(app, &nav_body).await
            };
            match nav_res {
                Ok(val) => {
                    if let Some(lbl) = val.get("label").and_then(Value::as_str) {
                        current_tab = Some(lbl.to_string());
                        tracked_gen = Some((lbl.to_string(), current_cancel_generation(lbl)));
                        if let Some(ref mut g) = guard {
                            g.switch_tab(lbl, "batch", Some(action));
                        } else {
                            guard = Some(AutomationSessionGuard::start(
                                app,
                                lbl,
                                "batch",
                                Some(action),
                            ));
                        }
                    }
                    results.push(json!({
                        "index": idx,
                        "action": action,
                        "ok": true,
                        "elapsedMs": step_started.elapsed().as_millis() as u64,
                        "data": val,
                    }));
                }
                Err(err) => {
                    if is_optional {
                        results.push(json!({
                            "index": idx,
                            "action": action,
                            "ok": true,
                            "skipped": true,
                            "optional": true,
                            "error": err.message,
                        }));
                    } else {
                        all_ok = false;
                        results.push(json!({
                            "index": idx,
                            "action": action,
                            "ok": false,
                            "error": err.message,
                        }));
                        if !continue_on_error {
                            break;
                        }
                    }
                }
            }
            idx += 1;
            continue;
        }

        let label = web_preview::resolve_target_preview_label(
            app,
            target_tab_arg(step_body).or(current_tab.as_deref()),
        )
        .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
        if tracked_gen.as_ref().map(|(l, _)| l.as_str()) != Some(label.as_str()) {
            tracked_gen = Some((label.clone(), current_cancel_generation(&label)));
        }
        current_tab = Some(label.clone());
        let wv = web_preview::preview_webview_checked(app, &label)
            .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;

        // 合并连续的纯 DOM 操作为单次页面内批执行（例如连续多字段 fill + select + scroll）；
        // 若中间某步返回 notFound，无缝回退到单步自动等待（call_runtime_with_auto_wait）重试而非直接失败。
        if skip_coalesce_idx != Some(idx) && is_coalescable_dom_step(action, step_body) {
            let mut end = idx + 1;
            while end < total
                && is_coalescable_dom_step(&normalized_steps[end].0, &normalized_steps[end].1)
            {
                end += 1;
            }
            if end - idx >= 2 {
                let batch_detail = format!("{}-{}/{total} · 批量 DOM 操作", idx + 1, end);
                if let Some(ref mut g) = guard {
                    g.switch_tab(&label, "batch", Some(&batch_detail));
                } else {
                    guard = Some(AutomationSessionGuard::start(
                        app,
                        &label,
                        "batch",
                        Some(&batch_detail),
                    ));
                }
                let js_steps: Vec<Value> = (idx..end)
                    .map(|k| prepare_dom_batch_step(&normalized_steps[k].0, &normalized_steps[k].1))
                    .collect();
                let batch_res = {
                    let _tab_lock = tab_execution_lock(&label).lock_owned().await;
                    call_runtime(
                        &wv,
                        "runDomBatch",
                        &json!({ "steps": js_steps, "continueOnError": false }),
                        DEFAULT_EVAL_TIMEOUT_MS,
                    )
                    .await
                }
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                let elapsed = step_started.elapsed().as_millis() as u64;
                let sub_results = batch_res
                    .get("results")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut stopped = false;
                let mut fallback_idx: Option<usize> = None;
                for (offset, item) in sub_results.into_iter().enumerate() {
                    let step_idx = idx + offset;
                    let step_act = &normalized_steps[step_idx].0;
                    if item.get("ok").and_then(Value::as_bool) == Some(false) {
                        if item.get("notFound").and_then(Value::as_bool) == Some(true) {
                            // 遇到动态尚未挂载的元素，回退为单步自动等待执行
                            fallback_idx = Some(step_idx);
                            break;
                        }
                        all_ok = false;
                        let err_msg = item
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("页面操作失败");
                        results.push(json!({
                            "index": step_idx,
                            "action": step_act,
                            "ok": false,
                            "error": err_msg,
                        }));
                        if !continue_on_error {
                            stopped = true;
                            break;
                        }
                        // continueOnError 模式下继续从失败步的下一步执行
                        fallback_idx = Some(step_idx + 1);
                        break;
                    } else {
                        results.push(json!({
                            "index": step_idx,
                            "action": step_act,
                            "ok": true,
                            "elapsedMs": if offset == 0 { elapsed } else { 0 },
                            "data": item,
                        }));
                    }
                }
                if stopped {
                    break;
                }
                if let Some(next_idx) = fallback_idx {
                    skip_coalesce_idx = Some(next_idx);
                    idx = next_idx;
                    continue;
                }
                idx = end;
                continue;
            }
        }
        if skip_coalesce_idx == Some(idx) {
            skip_coalesce_idx = None;
        }

        let detail = describe_action_detail(action, step_body);
        let progress_detail = match detail {
            Some(d) if total > 1 => Some(format!("{}/{total} · {d}", idx + 1)),
            None if total > 1 => Some(format!("{}/{total}", idx + 1)),
            other => other,
        };
        if let Some(ref mut g) = guard {
            g.switch_tab(&label, action, progress_detail.as_deref());
        } else {
            guard = Some(AutomationSessionGuard::start(
                app,
                &label,
                action,
                progress_detail.as_deref(),
            ));
        }

        // optional 步骤默认不做 1.5s 等待（除非显式指定 waitMs），避免关闭不存在弹窗时拖慢整条链路
        let step_auto_wait = if is_optional {
            0
        } else if idx > 0 {
            DEFAULT_BATCH_AUTO_WAIT_MS
        } else {
            DEFAULT_AUTO_WAIT_MS
        };
        let max_retries = u64_field(step_body, &["retries", "retry"], 0).min(3) as usize;
        let delay_after_ms = u64_field(step_body, &["delayMs", "waitAfterMs"], 0).min(10_000);
        let mut attempts_used = 0usize;
        let step_outcome = loop {
            let attempt_res = {
                let _tab_lock = tab_execution_lock(&label).lock_owned().await;
                run_single_action(app, &label, &wv, action, step_body, step_auto_wait).await
            };
            match attempt_res {
                Ok(val) => break Ok(val),
                Err(err) => {
                    let cancelled = current_global_cancel_generation() != start_global_gen
                        || tracked_gen
                            .as_ref()
                            .map(|(l, g)| current_cancel_generation(l) != *g)
                            .unwrap_or(false);
                    if cancelled || attempts_used >= max_retries {
                        break Err(err);
                    }
                    attempts_used += 1;
                    let mut slept = 0u64;
                    while slept < 250 {
                        let chunk = (250 - slept).min(50);
                        tokio::time::sleep(Duration::from_millis(chunk)).await;
                        slept += chunk;
                        if current_global_cancel_generation() != start_global_gen
                            || tracked_gen
                                .as_ref()
                                .map(|(l, g)| current_cancel_generation(l) != *g)
                                .unwrap_or(false)
                        {
                            break;
                        }
                    }
                }
            }
        };
        match step_outcome {
            Ok(val) => {
                let opened_new_tab = val.get("openedNewTab").and_then(Value::as_bool) == Some(true);
                let navigated = val.get("navigated").and_then(Value::as_bool) == Some(true);
                if action == "close" {
                    current_tab = None;
                    tracked_gen = None;
                    guard = None;
                } else if opened_new_tab {
                    // 若 click / fill --enter / fill-form 打开了新标签页，后续 batch 步骤自动跟随到新标签页并切换高亮边框
                    if let Some(new_lbl) = val.get("label").and_then(Value::as_str) {
                        current_tab = Some(new_lbl.to_string());
                        tracked_gen = Some((new_lbl.to_string(), current_cancel_generation(new_lbl)));
                        if let Some(ref mut g) = guard {
                            g.switch_tab(new_lbl, "batch", Some("跟随新标签页"));
                        }
                    }
                }
                let mut step_rec = json!({
                    "index": idx,
                    "action": action,
                    "ok": true,
                    "elapsedMs": step_started.elapsed().as_millis() as u64,
                    "data": val,
                });
                if attempts_used > 0 {
                    if let Some(obj) = step_rec.as_object_mut() {
                        obj.insert("attempts".to_string(), json!(attempts_used + 1));
                    }
                }
                results.push(step_rec);
                // 若当前步触发了页面跳转且后续还有 DOM 交互步，短暂等待 SPA 内容稳定，避免下一步命中骨架屏
                if (opened_new_tab || navigated) && idx + 1 < total {
                    let next_act = normalized_steps[idx + 1].0.as_str();
                    if !matches!(next_act, "open" | "search" | "wait" | "close" | "switch" | "focus" | "tabs") {
                        if let Some(ref next_lbl) = current_tab {
                            if let Ok(next_wv) = web_preview::preview_webview_checked(app, next_lbl) {
                                let next_gen = tracked_gen
                                    .as_ref()
                                    .map(|(_, g)| *g)
                                    .unwrap_or_else(|| current_cancel_generation(next_lbl));
                                let _ = wait_for_spa_content_settled(&next_wv, next_lbl, next_gen, 800).await;
                            }
                        }
                    }
                }
                if delay_after_ms > 0 {
                    let mut slept = 0u64;
                    while slept < delay_after_ms {
                        let chunk = (delay_after_ms - slept).min(50);
                        tokio::time::sleep(Duration::from_millis(chunk)).await;
                        slept += chunk;
                        if current_global_cancel_generation() != start_global_gen
                            || tracked_gen
                                .as_ref()
                                .map(|(l, g)| current_cancel_generation(l) != *g)
                                .unwrap_or(false)
                        {
                            break;
                        }
                    }
                }
            }
            Err(err) => {
                if is_optional {
                    results.push(json!({
                        "index": idx,
                        "action": action,
                        "ok": true,
                        "skipped": true,
                        "optional": true,
                        "elapsedMs": step_started.elapsed().as_millis() as u64,
                        "error": err.message,
                    }));
                } else {
                    all_ok = false;
                    results.push(json!({
                        "index": idx,
                        "action": action,
                        "ok": false,
                        "elapsedMs": step_started.elapsed().as_millis() as u64,
                        "error": err.message,
                    }));
                    if !continue_on_error {
                        break;
                    }
                }
            }
        }
        idx += 1;
    }

    drop(guard);
    let mut out = json!({
        "ok": all_ok,
        "label": current_tab,
        "count": results.len(),
        "elapsedMs": started.elapsed().as_millis() as u64,
        "steps": results,
    });
    if bool_field(body, &["snapshot"], false) {
        if let Some(ref lbl) = current_tab {
            let snap_gen = current_cancel_generation(lbl);
            if let Ok(final_out) = maybe_attach_post_snapshot(app, lbl, body, snap_gen, out.clone()).await {
                out = final_out;
            }
        }
    } else if !all_ok && snapshot_on_error {
        // 连续操作中途失败时自动附带轻量视口快照，让 Agent 单轮内即可看清现场并恢复，省去额外 inspect 往返
        if let Some(ref lbl) = current_tab {
            if let Ok(err_wv) = web_preview::preview_webview_checked(app, lbl) {
                if let Ok(snap) = call_runtime(
                    &err_wv,
                    "snapshot",
                    &json!({ "interactive": true, "viewport": true, "summary": true, "maxNodes": 80, "maxChars": 10000 }),
                    2500,
                )
                .await
                {
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("errorSnapshot".to_string(), snap);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// 兼容简洁写法（如 `{"click":"@e3"}`、`{"fill":"@e2","value":"hi"}`、`{"wait":300}`、
/// `{"wait":{"idle":true}}`、`{"snapshot":{"diff":true}}`、`{"assert":{"visible":"@e1"}}`）
/// 与标准写法（如 `{"action":"click","target":"@e3"}`）。
pub(crate) fn normalize_batch_step(step: &Value) -> CResult<(String, Value)> {
    let obj = step
        .as_object()
        .ok_or_else(|| CollabError::invalid("batch 的每一步都必须是 JSON 对象"))?;
    if let Some(action) = obj.get("action").and_then(Value::as_str) {
        return Ok((action.trim().to_ascii_lowercase(), step.clone()));
    }
    const SHORTHANDS: &[(&str, &str)] = &[
        ("open", "url"),
        ("search", "query"),
        ("click", "target"),
        ("fill", "target"),
        ("type", "target"),
        ("select", "target"),
        ("hover", "target"),
        ("highlight", "target"),
        ("upload", "file"),
        ("paste", "text"),
        ("find", "query"),
        ("locate", "query"),
        ("drag", "from"),
        ("press", "key"),
        ("key", "key"),
        ("scroll", "direction"),
        ("get", "kind"),
        ("eval", "script"),
        ("wait", "ms"),
        ("inspect", "summary"),
        ("extract", "kind"),
        ("fill-form", "fields"),
        ("fillform", "fields"),
        ("snapshot", "interactive"),
        ("screenshot", "som"),
        ("assert", "kind"),
        ("console", "level"),
        ("network", "filter"),
        ("diagnostics", "clear"),
        ("storage", "op"),
        ("cookies", "op"),
        ("dialog", "mode"),
        ("switch", "tab"),
        ("focus", "tab"),
        ("close", "tab"),
        ("back", "noop"),
        ("forward", "noop"),
        ("reload", "noop"),
    ];
    for (key, mapped_field) in SHORTHANDS {
        if let Some(val) = obj.get(*key) {
            let mut body = step.clone();
            if let Some(m) = body.as_object_mut() {
                if let Some(nested) = val.as_object() {
                    // 对象简写（如 {"wait":{"idle":true}}、{"snapshot":{"diff":true}}、{"assert":{"visible":"@e1"}}）
                    // 自动将嵌套字段展平到步骤体中；fill-form 的对象值本身即 fields（除非显式包含 "fields" 键）
                    if (*key == "fill-form" || *key == "fillform") && !nested.contains_key("fields") {
                        if !m.contains_key("fields") {
                            m.insert("fields".to_string(), val.clone());
                        }
                    } else {
                        for (nk, nv) in nested {
                            m.entry(nk.clone()).or_insert_with(|| nv.clone());
                        }
                        if *key == "assert" && !m.contains_key("kind") {
                            for kind_key in ["visible", "hidden", "checked", "text", "url", "title", "value"] {
                                if let Some(kv) = nested.get(kind_key) {
                                    m.insert("kind".to_string(), json!(kind_key));
                                    if matches!(kind_key, "visible" | "hidden" | "checked") {
                                        m.entry("target".to_string()).or_insert_with(|| kv.clone());
                                    } else {
                                        m.entry("expected".to_string()).or_insert_with(|| kv.clone());
                                    }
                                    break;
                                }
                            }
                        }
                    }
                } else if *key == "wait" && val.is_string() {
                    m.insert("target".to_string(), val.clone());
                } else if *key == "wait" && val.is_u64() {
                    m.insert("ms".to_string(), val.clone());
                } else if *key == "close" && val.is_boolean() {
                    // {"close": true} 关闭当前标签页，不覆盖 tab 字段
                } else if *mapped_field != "noop" && !m.contains_key(*mapped_field) {
                    if (*key != "snapshot" && *key != "screenshot") || val.is_boolean() {
                        m.insert((*mapped_field).to_string(), val.clone());
                    }
                }
            }
            return Ok(((*key).to_string(), body));
        }
    }
    Err(CollabError::invalid(format!(
        "无法识别的 batch 步骤：{step}"
    )))
}

fn percent_encode_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            _ => {
                out.push_str(&format!("%{:02X}", b));
            }
        }
    }
    out
}

pub(crate) fn build_site_search_url(query: &str, site: Option<&str>) -> String {
    let q = percent_encode_query(query.trim());
    match site.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "taobao" | "淘宝" => format!("https://s.taobao.com/search?q={q}"),
        "tmall" | "天猫" => format!("https://list.tmall.com/search_product.htm?q={q}"),
        "jd" | "京东" => format!("https://search.jd.com/Search?keyword={q}"),
        "baidu" | "百度" => format!("https://www.baidu.com/s?wd={q}"),
        "google" | "谷歌" => format!("https://www.google.com/search?q={q}"),
        "github" => format!("https://github.com/search?q={q}"),
        "bilibili" | "b站" | "bili" => format!("https://search.bilibili.com/all?keyword={q}"),
        "zhihu" | "知乎" => format!("https://www.zhihu.com/search?type=content&q={q}"),
        "xiaohongshu" | "xhs" | "小红书" => {
            format!("https://www.xiaohongshu.com/search_result?keyword={q}")
        }
        "amazon" | "亚马逊" => format!("https://www.amazon.com/s?k={q}"),
        "douban" | "豆瓣" => format!("https://www.douban.com/search?q={q}"),
        "bing" | "必应" | "" => format!("https://www.bing.com/search?q={q}"),
        other => {
            if other.contains("{q}") {
                other.replace("{q}", &q)
            } else {
                format!("https://www.bing.com/search?q={}", percent_encode_query(&format!("site:{other} {}", query.trim())))
            }
        }
    }
}

/// 一步直达搜索：直接打开目标站点搜索结果页并抽取主内容区卡片/视口快照（免去打开首页 → 找搜索框 → 输入 → 回车 4 步）。
async fn handle_search(app: &AppHandle, body: &Value) -> CResult<Value> {
    let query = str_field(body, &["query", "q", "text"])
        .ok_or_else(|| CollabError::invalid("search 需要 query 搜索词"))?;
    let site = str_field(body, &["site", "engine"]);
    let url = build_site_search_url(query, site);
    let mut open_body = json!({
        "url": url,
        "wait": true,
        "focus": bool_field(body, &["focus"], true),
    });
    if let Some(tab) = target_tab_arg(body) {
        open_body["tab"] = json!(tab);
    }
    if bool_field(body, &["sameTab", "reuseTab", "reuse"], false) {
        open_body["sameTab"] = json!(true);
    }
    let mut opened = handle_open(app, &open_body).await?;
    let Some(label) = opened.get("label").and_then(Value::as_str).map(str::to_string) else {
        return Ok(opened);
    };
    let limit = u64_field(body, &["limit"], 20).clamp(5, 40);
    if let Ok(wv) = web_preview::preview_webview_checked(app, &label) {
        let search_gen = current_cancel_generation(&label);
        // SPA 搜索页（淘宝/京东/小红书/B站）DOMContentLoaded 后常需 300-1000ms XHR 渲染商品卡：
        // 短窗轮询直至抽到 >=3 条真实卡片或网络静默，避免返回空白骨架屏。
        let card_deadline = Instant::now() + Duration::from_millis(2500);
        let card_started = Instant::now();
        let mut best_cards: Option<Value> = None;
        let mut best_count: u64 = 0;
        while Instant::now() < card_deadline {
            if current_cancel_generation(&label) != search_gen {
                return Err(cancelled_error());
            }
            if let Ok(c) = call_runtime(
                &wv,
                "extract",
                &json!({ "kind": "cards", "limit": limit }),
                3000,
            )
            .await
            {
                let cnt = c.get("count").and_then(Value::as_u64).unwrap_or(0);
                if cnt >= best_count {
                    best_count = cnt;
                    best_cards = Some(c);
                }
                if best_count >= 3 {
                    break;
                }
            }
            if card_started.elapsed().as_millis() >= 600 {
                if let Ok(st) = call_runtime(&wv, "checkWait", &json!({ "idle": true, "settleMs": 200, "elapsedMs": 600 }), 1200).await {
                    if st.get("done").and_then(Value::as_bool) == Some(true) {
                        break;
                    }
                }
            }
            web_preview::wait_state_change_or_timeout(Duration::from_millis(80)).await;
        }
        if best_count >= 3 {
            if let (Some(obj), Some(c)) = (opened.as_object_mut(), best_cards) {
                obj.insert("cards".to_string(), c);
            }
        } else if let Ok(snap) = call_runtime(
            &wv,
            "snapshot",
            &json!({ "interactive": true, "viewport": true, "summary": true, "maxNodes": 140, "maxChars": 16000 }),
            4000,
        )
        .await
        {
            if let Some(obj) = opened.as_object_mut() {
                obj.insert("snapshot".to_string(), snap);
            }
        }
    }
    if let Some(obj) = opened.as_object_mut() {
        obj.insert("query".to_string(), json!(query));
        if let Some(s) = site {
            obj.insert("site".to_string(), json!(s));
        }
    }
    Ok(opened)
}

/// 管理桥统一入口：`web.<subcommand>`。
pub async fn dispatch_management(app: &AppHandle, cmd: &str, body: Value) -> CResult<Value> {
    let sub = cmd.strip_prefix("web.").unwrap_or(cmd);
    match sub {
        "open" => handle_open(app, &body).await,
        "search" => handle_search(app, &body).await,
        "tabs" | "status" => {
            let tabs = web_preview::list_preview_tabs(app);
            let active = tabs.iter().find(|t| t.active).map(|t| t.label.clone());
            Ok(json!({
                "engine": "wise-builtin-webview",
                "count": tabs.len(),
                "activeLabel": active,
                "tabs": tabs,
            }))
        }
        "batch" => handle_batch(app, &body).await,
        "cancel" | "takeover" => {
            let label = web_preview::resolve_target_preview_label(app, target_tab_arg(&body))
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
            let gen = bump_cancel_generation(&label);
            clear_webview_fx(app, &label);
            web_preview::emit_automation_state(app, &label, false, "idle", None);
            let _ = web_preview::web_preview_focus(app.clone(), label.clone());
            Ok(json!({ "cancelled": true, "label": label, "generation": gen }))
        }
        _ => {
            let label = web_preview::resolve_target_preview_label(app, target_tab_arg(&body))
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
            let wv = web_preview::preview_webview_checked(app, &label)
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
            let _tab_lock = tab_execution_lock(&label).lock_owned().await;
            let detail = describe_action_detail(sub, &body);
            let _guard = AutomationSessionGuard::start(app, &label, sub, detail.as_deref());
            run_single_action(app, &label, &wv, sub, &body, DEFAULT_AUTO_WAIT_MS).await
        }
    }
}

/// Tauri 前端 IPC 命令：允许 Wise 界面/内部工具直接调用内置浏览器自动化引擎。
#[tauri::command]
pub async fn web_preview_automate(
    app: AppHandle,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let body = payload.unwrap_or_else(|| json!({}));
    dispatch_management(&app, &action, body)
        .await
        .map_err(|e| e.message)
}

/// Tauri 前端 IPC 命令：用户点击「接管」按钮，立即中止当前标签页的 AI 自动操作并把焦点交回用户。
#[tauri::command]
pub fn web_preview_cancel_automation(app: AppHandle, label: String) -> Result<u64, String> {
    let resolved = web_preview::resolve_target_preview_label(&app, Some(&label))?;
    let gen = bump_cancel_generation(&resolved);
    clear_webview_fx(&app, &resolved);
    web_preview::emit_automation_state(&app, &resolved, false, "idle", None);
    let _ = web_preview::web_preview_focus(app, resolved);
    Ok(gen)
}

pub fn cancel_all_automations(app: &AppHandle) -> u64 {
    let gen = bump_global_cancel_generation();
    for tab in web_preview::list_preview_tabs(app) {
        bump_cancel_generation(&tab.label);
        clear_webview_fx(app, &tab.label);
        web_preview::emit_automation_state(app, &tab.label, false, "idle", None);
    }
    gen
}

/// Tauri 前端 IPC 命令：会话取消或关闭时中止全部内置浏览器 AI 自动操作并清除浮层，不抢占焦点。
#[tauri::command]
pub fn web_preview_cancel_all_automation(app: AppHandle) -> Result<u64, String> {
    Ok(cancel_all_automations(&app))
}

fn append_snapshot_compact(buf: &mut String, snap: &Value) {
    if let Some(scroll) = snap.get("scroll") {
        let y = scroll.get("y").and_then(Value::as_u64).unwrap_or(0);
        let h = scroll.get("height").and_then(Value::as_u64).unwrap_or(0);
        let vh = scroll.get("clientHeight").and_then(Value::as_u64).unwrap_or(0);
        let count = snap.get("count").and_then(Value::as_u64).unwrap_or(0);
        let trunc = if snap.get("truncated").and_then(Value::as_bool) == Some(true) {
            " (truncated)"
        } else {
            ""
        };
        buf.push_str(&format!("scroll: {y}/{h} (vh={vh}) | refs: {count}{trunc}\n"));
    }
    if let Some(editors) = snap.get("richTextEditors").and_then(Value::as_array) {
        let refs: Vec<&str> = editors
            .iter()
            .filter_map(|e| e.get("ref").and_then(Value::as_str))
            .collect();
        if !refs.is_empty() {
            buf.push_str(&format!(
                "[richtext] {} accepts styled HTML directly via paste(html=..., replace=true) or fill(html=true) — write full inline-styled HTML in ONE call (no formatting probe needed)\n",
                refs.join(", ")
            ));
        }
    }
    if let Some(tree) = snap.get("tree").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        buf.push_str(tree);
        buf.push('\n');
    }
    if let Some(excerpt) = snap.get("excerpt").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        buf.push_str("--- excerpt ---\n");
        buf.push_str(excerpt);
        buf.push('\n');
    }
}

/// 将 `web.*` 结果格式化为无转义的紧凑纯文本，大幅压减 LLM 输入 Token（较 JSON 体积降 60–70%）。
pub fn format_compact_text(cmd: &str, val: &Value) -> String {
    let sub = cmd.strip_prefix("web.").unwrap_or(cmd);
    let mut out = String::with_capacity(512);
    let label = val.get("label").and_then(Value::as_str).unwrap_or("");
    let url = val.get("url").and_then(Value::as_str).unwrap_or("");
    let title = val.get("title").and_then(Value::as_str).unwrap_or("");

    match sub {
        "open" | "search" => {
            let ms = val.get("elapsedMs").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[ok] {title} | {url} (tab={label}, {ms}ms)\n"));
            if let Some(cards) = val.get("cards") {
                let count = cards.get("count").and_then(Value::as_u64).unwrap_or(0);
                out.push_str(&format!("cards ({count}):\n"));
                if let Some(tree) = cards.get("tree").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    out.push_str(tree);
                    out.push('\n');
                }
            }
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
        }
        "inspect" | "snapshot" => {
            out.push_str(&format!("[ok] {title} | {url} (tab={label})\n"));
            append_snapshot_compact(&mut out, val);
            out
        }
        "extract" => {
            let kind = val.get("kind").and_then(Value::as_str).unwrap_or("cards");
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[ok] extract:{kind} ({count}) | {title} | {url} (tab={label})\n"));
            if let Some(tree) = val.get("tree").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                out.push_str(tree);
                out.push('\n');
            } else if let Some(content) = val.get("content").and_then(Value::as_str) {
                out.push_str(content);
                out.push('\n');
            }
            out
        }
        "click" | "fill" | "type" | "select" | "press" | "key" | "hover" | "scroll" => {
            let new_tab = val.get("openedNewTab").and_then(Value::as_bool) == Some(true);
            let navigated = val.get("navigated").and_then(Value::as_bool) == Some(true);
            let target = val.get("target").and_then(Value::as_str).unwrap_or("");
            let name = val.get("name").and_then(Value::as_str).unwrap_or("");
            let mut head = format!("[ok] {sub}");
            if !target.is_empty() {
                head.push_str(&format!(" {target}"));
            }
            if !name.is_empty() && name != target {
                head.push_str(&format!(" ({name})"));
            }
            if val.get("nativeFallback").and_then(Value::as_bool) == Some(true) {
                head.push_str(" [native-iframe]");
            } else if val.get("native").and_then(Value::as_bool) == Some(true) {
                head.push_str(" [native]");
            }
            if new_tab {
                head.push_str(&format!(" -> newTab({label}): {title} | {url}"));
            } else if navigated {
                head.push_str(&format!(" -> navigated: {title} | {url}"));
            } else if !url.is_empty() {
                head.push_str(&format!(" | {url}"));
            }
            if sub == "scroll" {
                let sy = val.get("scrollY").and_then(Value::as_i64).unwrap_or(0);
                let sh = val.get("scrollHeight").and_then(Value::as_i64).unwrap_or(0);
                let at_bottom = val.get("atBottom").and_then(Value::as_bool).unwrap_or(false);
                head.push_str(&format!(" scrollY={sy}/{sh}{}", if at_bottom { " (bottom)" } else { "" }));
            }
            out.push_str(&head);
            out.push('\n');
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
        }
        "fill-form" | "fillform" | "fill_form" => {
            let filled = val.get("filledCount").and_then(Value::as_u64).unwrap_or(0);
            let failed = val.get("failedCount").and_then(Value::as_u64).unwrap_or(0);
            let new_tab = val.get("openedNewTab").and_then(Value::as_bool) == Some(true);
            let navigated = val.get("navigated").and_then(Value::as_bool) == Some(true);
            out.push_str(&format!("[ok] fill-form filled={filled} failed={failed} (tab={label})"));
            if new_tab {
                out.push_str(&format!(" -> newTab({label}): {title} | {url}"));
            } else if navigated {
                out.push_str(&format!(" -> navigated: {title} | {url}"));
            }
            out.push('\n');
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
        }
        "get" => {
            if let Some(s) = val.get("value").and_then(Value::as_str) {
                out.push_str(s);
                if !s.ends_with('\n') {
                    out.push('\n');
                }
                return out;
            }
            serde_json::to_string(val).unwrap_or_default()
        }
        "tabs" | "status" => {
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[ok] tabs ({count}):\n"));
            if let Some(arr) = val.get("tabs").and_then(Value::as_array) {
                for t in arr {
                    let lbl = t.get("label").and_then(Value::as_str).unwrap_or("");
                    let act = if t.get("active").and_then(Value::as_bool) == Some(true) { "*" } else { " " };
                    let ttl = t.get("title").and_then(Value::as_str).unwrap_or("");
                    let u = t.get("url").and_then(Value::as_str).unwrap_or("");
                    out.push_str(&format!("{act} {lbl} | {ttl} | {u}\n"));
                }
            }
            out
        }
        "screenshot" => {
            let path = val.get("path").and_then(Value::as_str).unwrap_or("");
            let w = val.get("width").and_then(Value::as_u64).unwrap_or(0);
            let h = val.get("height").and_then(Value::as_u64).unwrap_or(0);
            let bytes = val.get("bytes").and_then(Value::as_u64).unwrap_or(0);
            let fmt = val.get("format").and_then(Value::as_str).unwrap_or("png");
            out.push_str(&format!("[ok] screenshot {path} ({w}x{h}, {fmt}, {}KB, tab={label})\n", bytes / 1024));
            if let Some(tree) = val.get("tree").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                out.push_str(tree);
                out.push('\n');
            }
            out
        }
        "batch" => {
            let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            let ms = val.get("elapsedMs").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[{}] batch {count} steps ({ms}ms, tab={label})\n", if ok { "ok" } else { "partial" }));
            if let Some(steps) = val.get("steps").and_then(Value::as_array) {
                for st in steps {
                    let idx = st.get("index").and_then(Value::as_u64).unwrap_or(0) + 1;
                    let act = st.get("action").and_then(Value::as_str).unwrap_or("");
                    if st.get("skipped").and_then(Value::as_bool) == Some(true) {
                        let err = st.get("error").and_then(Value::as_str).unwrap_or("skipped");
                        out.push_str(&format!("#{idx} [skip] {act}: {err}\n"));
                    } else if st.get("ok").and_then(Value::as_bool) == Some(true) {
                        if let Some(data) = st.get("data") {
                            let line = format_compact_text(act, data);
                            out.push_str(&format!("#{idx} {line}"));
                        } else {
                            out.push_str(&format!("#{idx} [ok] {act}\n"));
                        }
                    } else {
                        let err = st.get("error").and_then(Value::as_str).unwrap_or("failed");
                        out.push_str(&format!("#{idx} [err] {act}: {err}\n"));
                    }
                }
            }
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            } else if let Some(err_snap) = val.get("errorSnapshot") {
                let err_title = err_snap.get("title").and_then(Value::as_str).unwrap_or("");
                let err_url = err_snap.get("url").and_then(Value::as_str).unwrap_or("");
                out.push_str(&format!("--- error-state: {err_title} | {err_url} ---\n"));
                append_snapshot_compact(&mut out, err_snap);
            }
            out
        }
        "find" | "locate" => {
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[ok] find ({count}) (tab={label})\n"));
            if let Some(arr) = val.get("matches").and_then(Value::as_array) {
                for m in arr.iter().take(15) {
                    let r = m.get("ref").and_then(Value::as_str).unwrap_or("");
                    let role = m.get("role").and_then(Value::as_str).unwrap_or("");
                    let name = m.get("name").and_then(Value::as_str).unwrap_or("");
                    let rect = m.get("rect");
                    let x = rect
                        .and_then(|rc| rc.get("x"))
                        .or_else(|| m.get("x"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round() as i64)
                        .unwrap_or(0);
                    let y = rect
                        .and_then(|rc| rc.get("y"))
                        .or_else(|| m.get("y"))
                        .and_then(Value::as_f64)
                        .map(|v| v.round() as i64)
                        .unwrap_or(0);
                    out.push_str(&format!("{r} [{role}] \"{name}\" ({x},{y})\n"));
                }
            }
            out
        }
        "wait" => {
            let ms = val.get("elapsedMs").or_else(|| val.get("ms")).and_then(Value::as_u64).unwrap_or(0);
            let settled = val.get("settled").and_then(Value::as_bool).unwrap_or(true);
            out.push_str(&format!("[ok] wait ({ms}ms, settled={settled}, tab={label})\n"));
            out
        }
        "diagnostics" => {
            let uncaught_arr = val.get("uncaughtErrors").or_else(|| val.get("errors")).and_then(Value::as_array);
            let console_arr = val.get("consoleErrors").or_else(|| val.get("console")).and_then(Value::as_array);
            let net_arr = val
                .get("failedRequests")
                .or_else(|| val.get("failedNetwork"))
                .or_else(|| val.get("network"))
                .and_then(Value::as_array);
            let errs = uncaught_arr.map(|a| a.len()).unwrap_or(0);
            let cons = console_arr.map(|a| a.len()).unwrap_or(0);
            let net = net_arr.map(|a| a.len()).unwrap_or(0);
            let inf = val
                .get("inflightRequests")
                .or_else(|| val.get("inflight"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            out.push_str(&format!("[ok] diagnostics errors={errs} console={cons} failedNet={net} inflight={inf} (tab={label})\n"));
            if let Some(arr) = uncaught_arr {
                for e in arr.iter().take(8) {
                    let msg = e.get("message").and_then(Value::as_str).unwrap_or_else(|| e.as_str().unwrap_or(""));
                    if !msg.is_empty() {
                        out.push_str(&format!("! {msg}\n"));
                    }
                }
            }
            if let Some(arr) = console_arr {
                for c in arr.iter().take(6) {
                    let msg = c.get("text").or_else(|| c.get("message")).and_then(Value::as_str).unwrap_or("");
                    if !msg.is_empty() {
                        out.push_str(&format!("[console.error] {msg}\n"));
                    }
                }
            }
            if let Some(arr) = net_arr {
                for n in arr.iter().take(8) {
                    let st = n.get("status").and_then(Value::as_u64).unwrap_or(0);
                    let m = n.get("method").and_then(Value::as_str).unwrap_or("GET");
                    let u = n.get("url").and_then(Value::as_str).unwrap_or("");
                    out.push_str(&format!("net {st} {m} {u}\n"));
                }
            }
            out
        }
        "console" => {
            let logs = val.get("logs").or_else(|| val.get("entries")).and_then(Value::as_array);
            let count = logs.map(|a| a.len()).unwrap_or(0);
            out.push_str(&format!("[ok] console ({count}, tab={label})\n"));
            if let Some(arr) = logs {
                for item in arr.iter().take(20) {
                    let lv = item.get("level").and_then(Value::as_str).unwrap_or("log");
                    let txt = item.get("text").or_else(|| item.get("message")).and_then(Value::as_str).unwrap_or("");
                    out.push_str(&format!("[{lv}] {txt}\n"));
                }
            }
            out
        }
        "network" => {
            let reqs = val.get("requests").or_else(|| val.get("entries")).and_then(Value::as_array);
            let count = reqs.map(|a| a.len()).unwrap_or(0);
            let inf = val.get("inflight").and_then(Value::as_u64).unwrap_or(0);
            out.push_str(&format!("[ok] network ({count}, inflight={inf}, tab={label})\n"));
            if let Some(arr) = reqs {
                for item in arr.iter().take(20) {
                    let st = item.get("status").and_then(Value::as_u64).unwrap_or(0);
                    let m = item.get("method").and_then(Value::as_str).unwrap_or("GET");
                    let u = item.get("url").and_then(Value::as_str).unwrap_or("");
                    let d = item.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
                    out.push_str(&format!("{st} {m} {u} ({d}ms)\n"));
                }
            }
            out
        }
        "assert" => {
            let passed = val.get("passed").and_then(Value::as_bool).unwrap_or(true);
            let detail = val.get("message").or_else(|| val.get("actual")).and_then(Value::as_str).unwrap_or("");
            out.push_str(&format!("[{}] assert {detail} (tab={label})\n", if passed { "ok" } else { "fail" }));
            out
        }
        "eval" => {
            match val.get("result").or_else(|| val.get("value")) {
                Some(Value::String(s)) => {
                    out.push_str(s);
                    if !s.ends_with('\n') {
                        out.push('\n');
                    }
                    out
                }
                Some(v) => format!("{}\n", serde_json::to_string(v).unwrap_or_default()),
                None => format!("[ok] eval (tab={label})\n"),
            }
        }
        "upload" | "paste" => {
            let target = val.get("target").and_then(Value::as_str).unwrap_or("");
            let files = val.get("fileCount").or_else(|| val.get("count")).and_then(Value::as_u64);
            out.push_str(&format!("[ok] {sub}"));
            if !target.is_empty() {
                out.push_str(&format!(" {target}"));
            }
            if let Some(n) = files {
                out.push_str(&format!(" files={n}"));
            }
            out.push_str(&format!(" (tab={label})\n"));
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
        }
        "back" | "forward" | "reload" | "close" | "switch" | "focus" | "cancel" | "takeover" => {
            out.push_str(&format!("[ok] {sub} (tab={label})"));
            if !url.is_empty() {
                out.push_str(&format!(" | {url}"));
            }
            out.push('\n');
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
        }
        _ => serde_json::to_string(val).unwrap_or_default(),
    }
}

pub fn format_compact_text_response(cmd: &str, res: CResult<Value>) -> axum::response::Response {
    use axum::http::{header, StatusCode};
    use axum::response::IntoResponse;

    match res {
        Ok(val) => {
            let text = format_compact_text(cmd, &val);
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                text,
            )
                .into_response()
        }
        Err(err) => {
            let status = match err.code.as_str() {
                codes::FORBIDDEN | codes::STALE_ATTEMPT => StatusCode::FORBIDDEN,
                codes::NOT_FOUND => StatusCode::NOT_FOUND,
                codes::INVALID_PAYLOAD | codes::INVALID_STATE => StatusCode::BAD_REQUEST,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            let text = format!("[error] {}: {}\n", err.code, err.message);
            (
                status,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                text,
            )
                .into_response()
        }
    }
}

/// 内置浏览器原生 MCP 工具定义（零外部 Chromium、零 Shell 进程开销、直接返回紧凑纯文本）。
pub fn mcp_tools_list() -> Value {
    json!([
        {
            "name": "wise_web_open",
            "description": "Open a URL in Wise's built-in browser (reuses active blank tab, waits until interactive). Pass snapshot=true to return viewport @eN refs + excerpt in one call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "snapshot": { "type": "boolean", "default": true },
                    "sameTab": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["url"]
            }
        },
        {
            "name": "wise_web_search",
            "description": "One-command search on popular sites (taobao/tmall/jd/baidu/google/bing/github/bilibili/zhihu/xiaohongshu/amazon/douban) and extract clickable @eN product/result cards.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "site": { "type": "string" },
                    "limit": { "type": "integer" },
                    "tab": { "type": "string" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "wise_web_inspect",
            "description": "Fast (<15ms) DOM digest returning viewport interactive @eN refs (enriched with card text) and concise page text excerpt. Prefer over screenshots.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": { "type": "string" },
                    "maxNodes": { "type": "integer" },
                    "includeHrefs": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_extract",
            "description": "Extract structured cards, detail page digest, forms, tables, or clean links from the main content area with live @eN refs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["cards", "detail", "forms", "tables", "links"], "default": "cards" },
                    "limit": { "type": "integer" },
                    "viewport": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_click",
            "description": "Click an element (@eN, text=..., placeholder=..., label=..., role=button:..., CSS, or x/y coordinates; pierces Shadow DOM and same-origin iframes). Auto-waits for visibility and disabled->enabled readiness (unless force=true), auto-falls back to macOS native isTrusted click on cross-origin iframes, follows new tabs or same-tab navigation, and optionally returns updated snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "native": { "type": "boolean", "description": "Use macOS AppKit native mouse event (isTrusted=true; no cursor hijack)" },
                    "force": { "type": "boolean", "description": "Bypass disabled/aria-disabled actionability auto-wait" },
                    "snapshot": { "type": "boolean" },
                    "double": { "type": "boolean" },
                    "right": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_fill",
            "description": "Fill an input/textarea/contenteditable element. Supports enter=true to submit and snapshot=true to return updated page state.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "value": { "type": "string" },
                    "enter": { "type": "boolean" },
                    "html": { "type": "boolean" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["target", "value"]
            }
        },
        {
            "name": "wise_web_fill_form",
            "description": "Fill multiple form fields in ONE in-page JS call by field label/placeholder/@eN/name. Auto-waits if mounting and follows navigation when submit is set.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fields": { "type": "object" },
                    "submit": { "description": "Boolean true to click submit button, or a target selector string" },
                    "html": { "type": "boolean" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["fields"]
            }
        },
        {
            "name": "wise_web_scroll",
            "description": "Instant deterministic scroll (down/up/top/bottom or target element) with optional post-scroll snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "direction": { "type": "string", "enum": ["down", "up", "top", "bottom", "left", "right"] },
                    "amount": { "type": "integer" },
                    "target": { "type": "string" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_batch",
            "description": "Execute a chained sequence of browser steps in ONE request (supports open/search/click/fill/fill-form/select/hover/press/scroll/wait/assert/switch/close and object shorthands like {\"wait\":{\"idle\":true}}). Coalesces consecutive pure-DOM steps with automatic notFound retry, supports per-step optional=true, retries (0-3), and delayMs, serializes per-tab execution, follows new tabs & SPA routes, and attaches a recovery snapshot on failure by default.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "steps": { "type": "array", "items": { "type": "object" } },
                    "snapshot": { "type": "boolean" },
                    "snapshotOnError": { "type": "boolean", "default": true },
                    "continueOnError": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["steps"]
            }
        },
        {
            "name": "wise_web_select",
            "description": "Select an option from a dropdown/select element by value or visible label.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "value": { "type": "string" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["target", "value"]
            }
        },
        {
            "name": "wise_web_press",
            "description": "Press a key or shortcut (e.g. Enter, Tab, Escape, Cmd+a, Shift+Tab). Pass native=true for macOS isTrusted AppKit key injection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "key": { "type": "string" },
                    "target": { "type": "string" },
                    "native": { "type": "boolean" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["key"]
            }
        },
        {
            "name": "wise_web_hover",
            "description": "Hover over an element (triggers both JS pointer events and macOS native MouseMoved for real CSS :hover dropdowns).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["target"]
            }
        },
        {
            "name": "wise_web_wait",
            "description": "Wait for an element/text/URL to appear or disappear (state=\"hidden\"), a JS predicate expression (fn), network idle, or fixed milliseconds.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "text": { "type": "string" },
                    "url": { "type": "string" },
                    "state": { "type": "string", "enum": ["visible", "hidden"] },
                    "fn": { "type": "string", "description": "JS predicate expression polled until truthy" },
                    "idle": { "type": "boolean" },
                    "ms": { "type": "integer" },
                    "timeoutMs": { "type": "integer" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_eval",
            "description": "Evaluate synchronous or async/await JavaScript inside the active page and return the serialized result.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "expr": { "type": "string" },
                    "tab": { "type": "string" }
                },
                "required": ["expr"]
            }
        },
        {
            "name": "wise_web_upload",
            "description": "Upload a local file directly into a file input or dropzone without triggering the native OS file picker.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "file": { "type": "string" },
                    "target": { "type": "string" },
                    "tab": { "type": "string" }
                },
                "required": ["file"]
            }
        },
        {
            "name": "wise_web_paste",
            "description": "Simulate a real clipboard paste of styled HTML, text, or a local image into a rich-text editor (WeChat MP/ProseMirror/Notion/TipTap). Pass replace=true to replace all existing editor content in ONE step.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "html": { "type": "string" },
                    "image": { "type": "string" },
                    "replace": { "type": "boolean" },
                    "snapshot": { "type": "boolean" },
                    "target": { "type": "string" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_diagnostics",
            "description": "Read captured console errors, uncaught exceptions, failed network requests, and inflight count.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "clear": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_screenshot",
            "description": "Capture a native WKWebView screenshot (use ONLY when user asks or visual-only content like CAPTCHA/canvas blocks DOM reading). Pass som=true for @eN numbered badges.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "som": { "type": "boolean" },
                    "selector": { "type": "string" },
                    "out": { "type": "string" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_navigate",
            "description": "Control browser history or tab lifecycle: back, forward, reload, switch, or close. Waits for navigation readiness by default and supports snapshot=true.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["back", "forward", "reload", "switch", "close"] },
                    "wait": { "type": "boolean", "default": true },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "wise_web_get",
            "description": "Extract page markdown, text, title, url, or meta.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["markdown", "text", "title", "url", "meta"], "default": "markdown" },
                    "main": { "type": "boolean" },
                    "maxChars": { "type": "integer" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_tabs",
            "description": "List all open Wise built-in browser tabs.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}

/// 处理原生 Streamable-HTTP MCP JSON-RPC 2.0 请求（`/v1/mcp/web`）。
pub async fn handle_mcp_jsonrpc(app: &AppHandle, req: Value) -> Value {
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "wise-builtin-browser", "version": "1.1.0" }
            }
        }),
        "notifications/initialized" | "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tools_list() }
        }),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let mut args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let mapped = match tool_name {
                "wise_web_open" => {
                    if let Some(obj) = args.as_object_mut() {
                        obj.entry("snapshot".to_string()).or_insert(Value::Bool(true));
                    }
                    "web.open"
                }
                "wise_web_search" => "web.search",
                "wise_web_inspect" => "web.inspect",
                "wise_web_extract" => "web.extract",
                "wise_web_click" => "web.click",
                "wise_web_fill" => "web.fill",
                "wise_web_fill_form" => "web.fill-form",
                "wise_web_scroll" => "web.scroll",
                "wise_web_batch" => "web.batch",
                "wise_web_select" => "web.select",
                "wise_web_press" => "web.press",
                "wise_web_hover" => "web.hover",
                "wise_web_wait" => "web.wait",
                "wise_web_eval" => "web.eval",
                "wise_web_upload" => "web.upload",
                "wise_web_paste" => "web.paste",
                "wise_web_diagnostics" => "web.diagnostics",
                "wise_web_screenshot" => "web.screenshot",
                "wise_web_navigate" => {
                    match args.get("action").and_then(Value::as_str).unwrap_or("reload") {
                        "back" => "web.back",
                        "forward" => "web.forward",
                        "close" => "web.close",
                        "switch" => "web.switch",
                        _ => "web.reload",
                    }
                }
                "wise_web_get" => "web.get",
                "wise_web_tabs" => "web.tabs",
                _ => {
                    return json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("Unknown MCP tool: {tool_name}") }
                    });
                }
            };
            match dispatch_management(app, mapped, args).await {
                Ok(val) => {
                    let text = format_compact_text(mapped, &val);
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }]
                        }
                    })
                }
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": format!("[error] {}: {}", err.code, err.message) }]
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Unsupported MCP method: {other}") }
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_batch_step_supports_shorthand_and_explicit() {
        let (act, body) = normalize_batch_step(&json!({ "click": "@e3" })).unwrap();
        assert_eq!(act, "click");
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e3"));

        let (act, body) =
            normalize_batch_step(&json!({ "fill": "@e2", "value": "Wise", "enter": true }))
                .unwrap();
        assert_eq!(act, "fill");
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e2"));
        assert_eq!(body.get("value").and_then(Value::as_str), Some("Wise"));
        assert_eq!(body.get("enter").and_then(Value::as_bool), Some(true));

        let (act, body) = normalize_batch_step(&json!({ "wait": 300 })).unwrap();
        assert_eq!(act, "wait");
        assert_eq!(body.get("ms").and_then(Value::as_u64), Some(300));

        let (act, body) = normalize_batch_step(&json!({ "wait": "#app" })).unwrap();
        assert_eq!(act, "wait");
        assert_eq!(body.get("target").and_then(Value::as_str), Some("#app"));

        let (act, body) =
            normalize_batch_step(&json!({ "action": "screenshot", "som": true })).unwrap();
        assert_eq!(act, "screenshot");
        assert_eq!(body.get("som").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn url_host_matching_works_for_bare_and_full_urls() {
        assert!(url_host_matches("https://www.google.com/search?q=1", "google.com"));
        assert!(!url_host_matches("https://example.com/search?q=1", "google.com"));
        assert!(url_host_matches("http://localhost:5173/dashboard", "localhost:5173"));
    }

    #[test]
    fn unwrap_eval_json_handles_double_encoded_and_direct_json() {
        let double = r#""{\"ok\":true,\"count\":5}""#;
        let v = unwrap_eval_json(double).unwrap();
        assert_eq!(v.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(v.get("count").and_then(Value::as_u64), Some(5));

        let direct = r#"{"ok":true,"title":"Hi"}"#;
        let v2 = unwrap_eval_json(direct).unwrap();
        assert_eq!(v2.get("title").and_then(Value::as_str), Some("Hi"));
    }

    #[test]
    fn cancel_generation_bumps_monotonically_per_label() {
        let lbl = "web-preview-unit-test-cancel";
        let other_lbl = "web-preview-unit-test-cancel-other";
        let g0 = current_cancel_generation(lbl);
        let g1 = bump_cancel_generation(lbl);
        let g2 = bump_cancel_generation(lbl);
        assert_eq!(g1, g0.wrapping_add(1));
        assert_eq!(g2, g1.wrapping_add(1));
        assert_eq!(current_cancel_generation(lbl), g2);

        let other_before = current_cancel_generation(other_lbl);
        let global_after = bump_global_cancel_generation();
        assert!(global_after >= 1);
        assert_eq!(current_cancel_generation(lbl), g2.wrapping_add(1));
        assert_eq!(current_cancel_generation(other_lbl), other_before.wrapping_add(1));
    }

    #[test]
    fn normalize_batch_step_supports_new_primitives() {
        let (act, body) = normalize_batch_step(&json!({ "find": "登录", "role": "button" })).unwrap();
        assert_eq!(act, "find");
        assert_eq!(body.get("query").and_then(Value::as_str), Some("登录"));

        let (act, body) = normalize_batch_step(&json!({ "drag": "@e1", "to": "@e2" })).unwrap();
        assert_eq!(act, "drag");
        assert_eq!(body.get("from").and_then(Value::as_str), Some("@e1"));
        assert_eq!(body.get("to").and_then(Value::as_str), Some("@e2"));

        let (act, body) = normalize_batch_step(&json!({ "highlight": "@e3", "label": "这里" })).unwrap();
        assert_eq!(act, "highlight");
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e3"));

        let (act, _) = normalize_batch_step(&json!({ "diagnostics": true })).unwrap();
        assert_eq!(act, "diagnostics");

        let (act, body) =
            normalize_batch_step(&json!({ "upload": "/tmp/cover.png", "target": "@e3" })).unwrap();
        assert_eq!(act, "upload");
        assert_eq!(body.get("file").and_then(Value::as_str), Some("/tmp/cover.png"));
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e3"));

        let (act, body) =
            normalize_batch_step(&json!({ "paste": "hello world", "target": "@e4" })).unwrap();
        assert_eq!(act, "paste");
        assert_eq!(body.get("text").and_then(Value::as_str), Some("hello world"));
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e4"));
    }

    #[test]
    fn upload_payload_reads_and_encodes_local_file() {
        let tmp = std::env::temp_dir().join("wise-web-auto-upload-test.png");
        std::fs::write(&tmp, b"fake-png-bytes").unwrap();
        let payload = build_upload_payload(&json!({
            "file": tmp.to_string_lossy(),
            "target": "@e5",
        }))
        .unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(payload.get("target").and_then(Value::as_str), Some("@e5"));
        let files = payload.get("files").and_then(Value::as_array).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(
            files[0].get("name").and_then(Value::as_str),
            Some("wise-web-auto-upload-test.png")
        );
        assert_eq!(
            files[0].get("mime").and_then(Value::as_str),
            Some("image/png")
        );
        assert!(files[0]
            .get("base64")
            .and_then(Value::as_str)
            .map(|s| !s.is_empty())
            .unwrap_or(false));
    }

    #[test]
    fn is_page_usable_returns_early_on_interactive_with_body() {
        assert!(!is_page_usable("about:blank", "complete", false, true, 1000));
        assert!(!is_page_usable("https://taobao.com", "loading", true, true, 1000));
        assert!(is_page_usable("https://taobao.com", "complete", true, false, 100));
        assert!(is_page_usable("https://taobao.com", "interactive", false, false, 100));
        assert!(!is_page_usable("https://taobao.com", "interactive", true, true, 200));
        assert!(is_page_usable("https://taobao.com", "interactive", true, true, 500));
        assert!(!is_page_usable("https://taobao.com", "interactive", true, false, 1000));
    }

    #[test]
    fn runtime_injection_epoch_cache_tracks_per_label() {
        let lbl = "web-preview-unit-test-epoch";
        assert!(!is_runtime_cached_for(lbl, 0));
        assert!(!is_runtime_cached_for(lbl, 1));
        mark_runtime_cached(lbl, 3);
        assert!(is_runtime_cached_for(lbl, 3));
        assert!(!is_runtime_cached_for(lbl, 4));
    }

    #[test]
    fn resolve_auto_wait_respects_defaults_explicit_and_no_wait() {
        assert_eq!(resolve_auto_wait_ms(&json!({ "target": "@e1" }), 800), 800);
        assert_eq!(resolve_auto_wait_ms(&json!({}), 800), 0);
        assert_eq!(resolve_auto_wait_ms(&json!({ "target": "@e1", "noWait": true }), 800), 0);
        assert_eq!(resolve_auto_wait_ms(&json!({ "target": "@e1", "waitMs": 2500 }), 800), 2500);
        assert_eq!(resolve_auto_wait_ms(&json!({ "target": "@e1", "wait": 0 }), 800), 0);
    }

    #[test]
    fn coalescable_dom_step_filters_nav_and_snapshot_steps() {
        assert!(is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "hi" })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "hi", "enter": true })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "hi", "snapshot": true })));
        assert!(is_coalescable_dom_step("select", &json!({ "target": "@e2", "value": "A" })));
        assert!(is_coalescable_dom_step("scroll", &json!({ "direction": "down", "amount": 500 })));
        assert!(!is_coalescable_dom_step("press", &json!({ "key": "Enter" })));
        assert!(is_coalescable_dom_step("press", &json!({ "key": "Tab" })));
        assert!(!is_coalescable_dom_step("click", &json!({ "target": "@e3" })));
    }

    #[test]
    fn format_compact_text_eliminates_json_escaping() {
        let val = json!({
            "opened": true,
            "label": "web-preview-1",
            "url": "https://www.taobao.com/",
            "title": "淘宝",
            "elapsedMs": 620,
            "snapshot": {
                "count": 2,
                "truncated": false,
                "scroll": { "y": 0, "height": 2400, "clientHeight": 800 },
                "tree": "@e1 [searchbox] \"搜索\"\n@e2 [button] \"找商品\"",
                "excerpt": "首页推荐"
            }
        });
        let text = format_compact_text("web.open", &val);
        assert!(text.contains("[ok] 淘宝 | https://www.taobao.com/ (tab=web-preview-1, 620ms)"));
        assert!(text.contains("@e1 [searchbox] \"搜索\""));
        assert!(!text.contains("\\\""));
        assert!(text.contains("--- excerpt ---\n首页推荐"));
    }

    #[test]
    fn build_site_search_url_maps_common_sites_and_encodes_utf8() {
        let tb = build_site_search_url("妮子大衣", Some("taobao"));
        assert_eq!(tb, "https://s.taobao.com/search?q=%E5%A6%AE%E5%AD%90%E5%A4%A7%E8%A1%A3");
        let jd = build_site_search_url("机械键盘", Some("京东"));
        assert!(jd.starts_with("https://search.jd.com/Search?keyword="));
        let gh = build_site_search_url("tauri webview", Some("github"));
        assert_eq!(gh, "https://github.com/search?q=tauri%20webview");
        let tools = mcp_tools_list();
        assert!(tools.as_array().map(|a| a.len() >= 10).unwrap_or(false));
        let click_tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t.get("name").and_then(Value::as_str) == Some("wise_web_click"))
            .expect("wise_web_click tool");
        assert!(click_tool["inputSchema"]["properties"]["native"].is_object());
        assert!(click_tool["inputSchema"]["properties"]["x"].is_object());
        assert!(click_tool["inputSchema"]["properties"]["y"].is_object());
    }

    #[test]
    fn format_compact_text_tags_native_and_iframe_clicks() {
        let native_text = format_compact_text(
            "web.click",
            &json!({
                "ok": true,
                "target": "@e7",
                "name": "立即购买",
                "url": "https://example.com",
                "native": true
            }),
        );
        assert!(native_text.contains("[ok] click @e7 (立即购买) [native]"));

        let iframe_text = format_compact_text(
            "web.click",
            &json!({
                "ok": true,
                "target": "(200,300)",
                "url": "https://example.com",
                "native": true,
                "nativeFallback": true
            }),
        );
        assert!(iframe_text.contains("[native-iframe]"));
    }

    #[test]
    fn parse_native_key_spec_maps_combos_and_special_keys() {
        let (ch, code, ctrl, meta, alt, shift) =
            parse_native_key_spec("Cmd+Shift+a", false, false, false, false);
        assert_eq!(ch, "a");
        assert_eq!(code, 0);
        assert!(!ctrl && meta && !alt && shift);

        let (ch_enter, code_enter, ..) =
            parse_native_key_spec("Enter", false, false, false, false);
        assert_eq!(ch_enter, "\r");
        assert_eq!(code_enter, 36);

        let (ch_esc, code_esc, ..) = parse_native_key_spec("Esc", false, false, false, false);
        assert_eq!(ch_esc, "\u{1b}");
        assert_eq!(code_esc, 53);

        let (ch_down, code_down, ..) =
            parse_native_key_spec("ArrowDown", false, false, false, false);
        assert_eq!(ch_down, "\u{f701}");
        assert_eq!(code_down, 125);
    }

    #[test]
    fn mcp_tools_list_exposes_complete_self_sufficient_suite() {
        let tools = mcp_tools_list();
        let names: HashSet<&str> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        for required in [
            "wise_web_open",
            "wise_web_search",
            "wise_web_inspect",
            "wise_web_extract",
            "wise_web_click",
            "wise_web_fill",
            "wise_web_fill_form",
            "wise_web_select",
            "wise_web_press",
            "wise_web_hover",
            "wise_web_scroll",
            "wise_web_batch",
            "wise_web_wait",
            "wise_web_eval",
            "wise_web_upload",
            "wise_web_paste",
            "wise_web_diagnostics",
            "wise_web_screenshot",
            "wise_web_navigate",
            "wise_web_get",
            "wise_web_tabs",
        ] {
            assert!(names.contains(required), "missing MCP tool: {required}");
        }
    }

    #[test]
    fn format_compact_text_covers_extended_commands_and_batch_snapshot() {
        let diag = format_compact_text(
            "web.diagnostics",
            &json!({
                "label": "web-preview-1",
                "errors": [{ "message": "ReferenceError: foo" }],
                "console": [],
                "failedNetwork": [{ "status": 500, "method": "POST", "url": "https://api.example/x" }],
                "inflight": 0
            }),
        );
        assert!(diag.contains("[ok] diagnostics errors=1"));
        assert!(diag.contains("! ReferenceError: foo"));
        assert!(diag.contains("net 500 POST https://api.example/x"));

        let batch = format_compact_text(
            "web.batch",
            &json!({
                "ok": true,
                "label": "web-preview-1",
                "count": 1,
                "elapsedMs": 28,
                "steps": [{ "index": 0, "action": "fill", "ok": true, "data": { "target": "@e1" } }],
                "snapshot": {
                    "count": 1,
                    "truncated": false,
                    "tree": "@e1 [button] \"提交\""
                }
            }),
        );
        assert!(batch.contains("[ok] batch 1 steps (28ms"));
        assert!(batch.contains("@e1 [button] \"提交\""));

        let eval_txt = format_compact_text("web.eval", &json!({ "value": 42 }));
        assert_eq!(eval_txt.trim(), "42");

        let rich_snap = format_compact_text(
            "web.inspect",
            &json!({
                "label": "web-preview-1",
                "title": "公众号编辑器",
                "url": "https://mp.weixin.qq.com/cgi-bin/appmsg",
                "count": 1,
                "truncated": false,
                "scroll": { "y": 0, "height": 1200, "clientHeight": 800 },
                "richTextEditors": [{ "ref": "@e42", "name": "从这里开始写正文", "engine": "ProseMirror" }],
                "tree": "@e42 [textbox] \"从这里开始写正文\" (richtext:html)"
            }),
        );
        assert!(rich_snap.contains("[richtext] @e42 accepts styled HTML directly"));
        assert!(rich_snap.contains("(richtext:html)"));
    }

    #[test]
    fn normalize_batch_step_flattens_object_shorthands_and_tab_actions() {
        let (act, body) = normalize_batch_step(&json!({ "wait": { "idle": true, "settleMs": 200 } })).unwrap();
        assert_eq!(act, "wait");
        assert_eq!(body.get("idle").and_then(Value::as_bool), Some(true));
        assert_eq!(body.get("settleMs").and_then(Value::as_u64), Some(200));
        assert!(body.get("ms").is_none());

        let (act, body) = normalize_batch_step(&json!({ "snapshot": { "diff": true, "viewport": true } })).unwrap();
        assert_eq!(act, "snapshot");
        assert_eq!(body.get("diff").and_then(Value::as_bool), Some(true));
        assert_eq!(body.get("viewport").and_then(Value::as_bool), Some(true));

        let (act, body) = normalize_batch_step(&json!({ "assert": { "visible": "@e1" } })).unwrap();
        assert_eq!(act, "assert");
        assert_eq!(body.get("kind").and_then(Value::as_str), Some("visible"));
        assert_eq!(body.get("target").and_then(Value::as_str), Some("@e1"));

        let (act, body) = normalize_batch_step(&json!({ "assert": { "url": "/dashboard" } })).unwrap();
        assert_eq!(act, "assert");
        assert_eq!(body.get("kind").and_then(Value::as_str), Some("url"));
        assert_eq!(body.get("expected").and_then(Value::as_str), Some("/dashboard"));

        let (act, body) = normalize_batch_step(&json!({ "search": "蛋白质", "site": "zhihu" })).unwrap();
        assert_eq!(act, "search");
        assert_eq!(body.get("query").and_then(Value::as_str), Some("蛋白质"));
        assert_eq!(body.get("site").and_then(Value::as_str), Some("zhihu"));

        let (act, body) = normalize_batch_step(&json!({ "fill-form": { "标题": "测试", "作者": "Wise" }, "submit": true })).unwrap();
        assert_eq!(act, "fill-form");
        assert_eq!(body["fields"]["标题"].as_str(), Some("测试"));
        assert_eq!(body.get("submit").and_then(Value::as_bool), Some(true));

        let (act, body) = normalize_batch_step(&json!({ "switch": "web-preview-2" })).unwrap();
        assert_eq!(act, "switch");
        assert_eq!(body.get("tab").and_then(Value::as_str), Some("web-preview-2"));

        let (act, body) = normalize_batch_step(&json!({ "close": true })).unwrap();
        assert_eq!(act, "close");
        assert!(body.get("tab").is_none());
    }

    #[test]
    fn coalescable_dom_step_excludes_hover_native_optional_and_explicit_wait() {
        assert!(!is_coalescable_dom_step("hover", &json!({ "target": "@e1" })));
        assert!(!is_coalescable_dom_step("press", &json!({ "key": "Tab", "native": true })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "optional": true })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "waitMs": 1000 })));
        assert!(is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "waitMs": 0 })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "retries": 2 })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "delayMs": 300 })));
        assert!(!is_coalescable_dom_step("fill", &json!({ "target": "@e1", "value": "x", "waitAfterMs": 200 })));
    }

    #[test]
    fn tab_execution_lock_reuses_per_label_mutex_and_cleans_up() {
        let lbl = "test-tab-lock-unit-1";
        let a = tab_execution_lock(lbl);
        let b = tab_execution_lock(lbl);
        assert!(std::sync::Arc::ptr_eq(&a, &b));
        cleanup_label_state(lbl);
        let c = tab_execution_lock(lbl);
        assert!(!std::sync::Arc::ptr_eq(&a, &c));
        cleanup_label_state(lbl);
    }

    #[test]
    fn format_compact_text_handles_eval_result_diagnostics_find_rect_and_batch_recovery() {
        let eval_res = format_compact_text("web.eval", &json!({ "ok": true, "result": "hello" }));
        assert_eq!(eval_res.trim(), "hello");

        let find_txt = format_compact_text(
            "web.find",
            &json!({
                "label": "web-preview-1",
                "count": 1,
                "matches": [{ "ref": "@e5", "role": "button", "name": "保存", "rect": { "x": 120, "y": 340, "width": 80, "height": 32 } }]
            }),
        );
        assert!(find_txt.contains("@e5 [button] \"保存\" (120,340)"));

        let diag_js = format_compact_text(
            "web.diagnostics",
            &json!({
                "label": "web-preview-1",
                "inflightRequests": 2,
                "uncaughtErrors": [{ "message": "TypeError: boom" }],
                "consoleErrors": [{ "text": "Failed to load resource" }],
                "failedRequests": [{ "status": 403, "method": "GET", "url": "https://api.example/me" }]
            }),
        );
        assert!(diag_js.contains("errors=1 console=1 failedNet=1 inflight=2"));
        assert!(diag_js.contains("! TypeError: boom"));
        assert!(diag_js.contains("[console.error] Failed to load resource"));
        assert!(diag_js.contains("net 403 GET https://api.example/me"));

        let batch_err = format_compact_text(
            "web.batch",
            &json!({
                "ok": false,
                "label": "web-preview-1",
                "count": 2,
                "elapsedMs": 120,
                "steps": [
                    { "index": 0, "action": "click", "ok": true, "skipped": true, "optional": true, "error": "未找到目标元素" },
                    { "index": 1, "action": "click", "ok": false, "error": "未找到目标元素: @e9" }
                ],
                "errorSnapshot": {
                    "title": "登录页",
                    "url": "https://example.com/login",
                    "count": 1,
                    "truncated": false,
                    "tree": "@e1 [button] \"重新登录\""
                }
            }),
        );
        assert!(batch_err.contains("[partial] batch 2 steps"));
        assert!(batch_err.contains("#1 [skip] click: 未找到目标元素"));
        assert!(batch_err.contains("#2 [err] click: 未找到目标元素: @e9"));
        assert!(batch_err.contains("--- error-state: 登录页 | https://example.com/login ---"));
        assert!(batch_err.contains("@e1 [button] \"重新登录\""));
    }
}
