//! Wise 内置浏览器顶级自动操作引擎（参考 Antigravity 架构）：
//!
//! 直接操作 Wise 主窗口内嵌的原生子 webview（`web-preview-*`），无需启动外部 Chromium，
//! 共享持久化登录态，毫秒级响应：
//! - 确定性 `@e1`/`@e2` 交互快照（支持 Shadow DOM、同源 iframe、`--diff` 增量输出）
//! - 顺滑拟真 DOM 操作（click/fill/type/select/press/hover/scroll/wait/get/eval/assert/batch）
//! - Antigravity 风格页面内 AI 光标/涟漪视觉反馈 + 面板高亮边框事件
//! - macOS 原生 `WKWebView::takeSnapshotWithConfiguration:` 零权限高速截图（支持 `--som` 编号标注）

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

use crate::collaboration::error::{codes, CResult, CollabError};
use crate::collaboration::open_web;
use crate::web_preview;

const DEFAULT_EVAL_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS: u64 = 12_000;
const DEFAULT_OPEN_WAIT_TIMEOUT_MS: u64 = 12_000;
const WAIT_POLL_INTERVAL_MS: u64 = 60;

/// 页面加载前注入的超轻量诊断与网络空闲探针（仅驻留页面内存，不暴露任何 Tauri IPC）：
/// 从第一毫秒起捕获 console.error/warn/log、未捕获异常、fetch/XHR 请求状态与在途请求数，
/// 供 `wise web diagnostics` / `console` / `network` / `wait --idle` 零延迟读取。
pub const EARLY_DIAGNOSTICS_INIT_JS: &str = r##"
(() => {
  if (window.__wiseProbe && window.__wiseProbe.v === 2) return;
  const MAX_LOGS = 200;
  const MAX_NET = 200;
  const MAX_ERR = 100;
  const probe = {
    v: 2,
    console: [],
    errors: [],
    network: [],
    dialogs: [],
    dialogPolicy: null,
    inflight: 0,
    lastActivityAt: Date.now(),
    lastMutationAt: Date.now(),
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
      probe.inflight++;
      probe.lastActivityAt = start;
      return origFetch(input, init).then(
        (res) => {
          probe.inflight = Math.max(0, probe.inflight - 1);
          probe.lastActivityAt = Date.now();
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
          probe.inflight = Math.max(0, probe.inflight - 1);
          probe.lastActivityAt = Date.now();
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
      probe.inflight++;
      probe.lastActivityAt = start;
      let done = false;
      const finish = (failed) => {
        if (done) return;
        done = true;
        probe.inflight = Math.max(0, probe.inflight - 1);
        probe.lastActivityAt = Date.now();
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
      const mo = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const t = records[i].target;
          if (t && t.id && String(t.id).startsWith('__wise-auto-')) continue;
          probe.lastMutationAt = Date.now();
          break;
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    };
    if (document.documentElement) startMutObserver();
    else document.addEventListener('DOMContentLoaded', startMutObserver, { once: true });
  } catch (_) {}
  window.__wiseProbe = probe;
})();
"##;

fn cancel_generations() -> &'static Mutex<HashMap<String, u64>> {
    static MAP: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_cancel_generation(label: &str) -> u64 {
    cancel_generations()
        .lock()
        .ok()
        .and_then(|m| m.get(label).copied())
        .unwrap_or(0)
}

pub(crate) fn bump_cancel_generation(label: &str) -> u64 {
    if let Ok(mut m) = cancel_generations().lock() {
        let entry = m.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    } else {
        0
    }
}

/// 注入到子 webview 内的轻量级零依赖自动化运行时（幂等安装，Shadow DOM 隔离 FX 浮层）。
const WEB_AUTOMATION_RUNTIME_JS: &str = r##"
(() => {
  if (window.__wiseAuto && window.__wiseAuto.version === 5) return true;

  const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION'
  ]);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox',
    'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'slider', 'spinbutton', 'listbox', 'treeitem'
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

  function getViewportRect(el) {
    if (!el || !el.getBoundingClientRect) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    const r = el.getBoundingClientRect();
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

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const win = ownerWin(el);
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5;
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

  function isInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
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
    const win = ownerWin(el);
    const style = win.getComputedStyle(el);
    if (style && style.cursor === 'pointer') {
      const txt = cleanText(el.innerText || el.textContent, 80);
      if (el.children.length <= 5 && txt.length > 0 && txt.length <= 80) return true;
      // 识别图标型工具栏按钮与自定义卡片（如富文本编辑器工具栏图标、封面卡片等）
      const hint = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-tooltip') || el.getAttribute('data-title');
      if (hint && hint.trim()) return true;
      if (el.children.length <= 3 && (el.querySelector('svg, img, i'))) {
        const r = el.getBoundingClientRect();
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
    if (el.id) {
      try {
        const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent) return cleanText(lbl.textContent);
      } catch (_) {}
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel && parentLabel !== el) {
      const t = cleanText(parentLabel.textContent);
      if (t) return t;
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
    const txt = cleanText(el.innerText || el.textContent || '');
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
        const siblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(cur) + 1;
          seg += ':nth-of-type(' + idx + ')';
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
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = root.nodeType === 1 ? root : walker.nextNode();
    while (node && out.length < maxScan) {
      if (node.id === '__wise-auto-fx-root' || node.id === '__wise-auto-som-root') {
        node = walker.nextNode();
        continue;
      }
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
    if (/^text[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^text[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = [];
      collectElements(document.body, all, 3000);
      let best = null;
      let bestScore = Infinity;
      for (const el of all) {
        if (!isVisible(el)) continue;
        const name = accessibleName(el).toLowerCase();
        if (!name || !name.includes(needle)) continue;
        const score = (name === needle ? 0 : 10) + (isInteractive(el) ? 0 : 5) + name.length / 1000;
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

  // --- Antigravity-style Visual FX (Shadow DOM isolated, crisp solid red target frame) ---
  function ensureFxRoot() {
    let host = document.getElementById('__wise-auto-fx-root');
    if (host && host.shadowRoot) {
      if (host.dataset.wiseFxV === '2') return host.shadowRoot;
      host.remove();
    }
    host = document.createElement('div');
    host.id = '__wise-auto-fx-root';
    host.dataset.wiseFxV = '2';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .halo {
          position: fixed;
          box-sizing: border-box;
          border: 3px solid #dc3522;
          background: transparent;
          border-radius: 3px;
          box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72), 0 1px 4px rgba(220, 53, 34, 0.24);
          transition: left 150ms cubic-bezier(0.22, 1, 0.36, 1), top 150ms cubic-bezier(0.22, 1, 0.36, 1), width 150ms cubic-bezier(0.22, 1, 0.36, 1), height 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
          opacity: 0;
          pointer-events: none;
        }
        .halo.show { opacity: 1; }
        .ripple {
          position: fixed;
          width: 24px;
          height: 24px;
          margin-left: -12px;
          margin-top: -12px;
          border-radius: 999px;
          border: 2px solid #dc3522;
          background: transparent;
          opacity: 0;
          pointer-events: none;
        }
        .ripple.pop {
          animation: wiseRipple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        @keyframes wiseRipple {
          0% { transform: scale(0.35); opacity: 0.9; }
          100% { transform: scale(1.9); opacity: 0; }
        }
      </style>
      <div class="halo"></div>
      <div class="ripple"></div>
    `;
    (document.documentElement || document.body).appendChild(host);
    return shadow;
  }

  const fx = {
    highlight(el, x, y, withRipple = false) {
      try {
        const shadow = ensureFxRoot();
        const halo = shadow.querySelector('.halo');
        const ripple = shadow.querySelector('.ripple');
        if (el) {
          const r = getViewportRect(el);
          const pad = 2;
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
          state.lastCursor = { x, y };
          if (withRipple && ripple) {
            ripple.style.left = x + 'px';
            ripple.style.top = y + 'px';
            ripple.classList.remove('pop');
            void ripple.offsetWidth;
            ripple.classList.add('pop');
          }
        }
        clearTimeout(state.fxTimer);
        state.fxTimer = setTimeout(() => {
          halo.classList.remove('show');
        }, 1400);
      } catch (_) {}
    },
    clear() {
      try {
        clearTimeout(state.fxTimer);
        const host = document.getElementById('__wise-auto-fx-root');
        if (host && host.shadowRoot) {
          const halo = host.shadowRoot.querySelector('.halo');
          if (halo) halo.classList.remove('show');
        }
        const spot = document.getElementById('__wise-auto-spotlight-root');
        if (spot) spot.remove();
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

  function snapshot(opts = {}) {
    const interactiveOnly = opts.interactive !== false;
    const viewportOnly = opts.viewport === true || opts.viewportOnly === true;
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
    let refSeq = 0;
    let totalChars = 0;
    let truncated = false;
    let fileInputs = 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const el of all) {
      if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file') {
        fileInputs++;
      }
      if (items.length >= maxNodes) { truncated = true; continue; }
      if (!isVisible(el)) continue;
      const interactive = isInteractive(el);
      if (interactiveOnly && !interactive) continue;

      const rect = getViewportRect(el);
      if (viewportOnly && (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw)) {
        continue;
      }

      const role = inferRole(el);
      const name = accessibleName(el);
      const val = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')
        ? cleanText(el.value, 80)
        : '';

      if (!interactive && !name) continue;
      if (filter) {
        const hay = (role + ' ' + name + ' ' + val).toLowerCase();
        if (!hay.includes(filter)) continue;
      }

      let ref = null;
      if (interactive) {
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

      let line = (ref ? ref + ' ' : '') + '[' + role + ']';
      if (name) line += ' ' + JSON.stringify(name);
      if (val && val !== name) line += ' value=' + JSON.stringify(val);
      if (el.tagName === 'A' && el.getAttribute('href')) {
        line += ' href=' + JSON.stringify(cleanText(el.getAttribute('href'), 80));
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
      tree: outputText,
    };
  }

  function som(show) {
    const existing = document.getElementById('__wise-auto-som-root');
    if (!show) {
      if (existing) existing.remove();
      return { ok: true, visible: false };
    }
    if (state.refs.size === 0) {
      snapshot({ interactive: true });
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
    let count = 0;
    const vw = window.innerWidth, vh = window.innerHeight;
    for (const [ref, el] of state.refs.entries()) {
      if (!el || !el.isConnected || !isVisible(el)) continue;
      const r = getViewportRect(el);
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
      shadow.appendChild(box);
      shadow.appendChild(tag);
      count++;
    }
    (document.documentElement || document.body).appendChild(host);
    return { ok: true, visible: true, count };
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
    if (opts.target) {
      el = resolveTarget(opts.target);
      if (!el) return { ok: false, error: '未找到目标元素: ' + opts.target };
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
          const inner = el.contentDocument && el.contentDocument.elementFromPoint(x - fr.left, y - fr.top);
          if (inner) {
            el = inner;
            localX = x - fr.left;
            localY = y - fr.top;
          }
        } catch (_) {}
      }
      if (!el) return { ok: false, error: '坐标处无元素: (' + x + ', ' + y + ')' };
    } else {
      return { ok: false, error: 'click 需要 target 或 x/y 坐标' };
    }

    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    let obscuredBy = null;
    try {
      const hit = doc.elementFromPoint(localX, localY);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        // 可能被顶部吸顶栏遮挡：向上微调滚动再复查一次
        win.scrollBy({ top: -72, behavior: 'instant' });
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

    fx.highlight(el, x, y, true);

    const button = opts.right ? 2 : 0;
    const buttons = opts.right ? 2 : 1;
    const common = { bubbles: true, cancelable: true, view: win, clientX: localX, clientY: localY, button, buttons };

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
      url: location.href,
      ...(obscuredBy ? { obscuredBy } : {}),
    };
  }

  function setNativeValue(el, value) {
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
  }

  function dispatchKey(el, key, opts = {}) {
    const init = {
      key,
      code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
      bubbles: true,
      cancelable: true,
      ctrlKey: Boolean(opts.ctrl),
      metaKey: Boolean(opts.meta),
      altKey: Boolean(opts.alt),
      shiftKey: Boolean(opts.shift),
    };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  function fill(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, error: '未找到输入框元素: ' + opts.target };
    ensureInView(el);
    const r = getViewportRect(el);
    fx.highlight(el, r.left + r.width / 2, r.top + r.height / 2, false);

    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }

    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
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
      // 兼容公众号 UEditor / TipTap / ProseMirror / Lexical / Slate 等富文本与 iframe 编辑器
      let usedExec = false;
      try {
        const sel = win.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          if (append) range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
          usedExec = doc.execCommand(asHtml ? 'insertHTML' : 'insertText', false, value);
        }
      } catch (_) {}
      if (!usedExec) {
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

    if (opts.enter) {
      dispatchKey(el, 'Enter');
      const form = el.closest && el.closest('form');
      if (form) {
        if (typeof form.requestSubmit === 'function') {
          try { form.requestSubmit(); } catch (_) {}
        } else {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
      }
    }

    return {
      ok: true,
      target: opts.target,
      tag: el.tagName.toLowerCase(),
      value: el.isContentEditable ? el.textContent : el.value,
    };
  }

  function select(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, error: '未找到下拉选择元素: ' + opts.target };
    ensureInView(el);
    fx.highlight(el, undefined, undefined, false);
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
    if (!el) return { ok: false, error: '未找到目标元素' };
    const parsed = parseKeyCombo(opts.key, opts);
    if (!parsed.key) return { ok: false, error: '缺少 key 参数' };
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (opts.target && typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }

    const key = parsed.key;
    const lower = key.toLowerCase();
    const isEditable = el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';

    dispatchKey(el, key, parsed);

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
    } else if (key === 'Enter' && el.closest && el.closest('form')) {
      try { el.closest('form').requestSubmit(); } catch (_) {}
    }
    return {
      ok: true,
      key,
      modifiers: { ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift },
      activeTag: ((doc.activeElement || el).tagName || '').toLowerCase(),
    };
  }

  function hover(opts = {}) {
    const el = resolveTarget(opts.target);
    if (!el) return { ok: false, error: '未找到悬停元素: ' + opts.target };
    ensureInView(el);
    const vr = getViewportRect(el);
    const lr = el.getBoundingClientRect();
    const win = ownerWin(el);
    const x = vr.left + vr.width / 2;
    const y = vr.top + vr.height / 2;
    fx.highlight(el, x, y, false);
    const init = { bubbles: true, cancelable: true, view: win, clientX: lr.left + lr.width / 2, clientY: lr.top + lr.height / 2 };
    try { el.dispatchEvent(new win.PointerEvent('pointerover', init)); } catch (_) {}
    try { el.dispatchEvent(new win.PointerEvent('pointerenter', { ...init, bubbles: false })); } catch (_) {}
    el.dispatchEvent(new win.MouseEvent('mouseover', init));
    el.dispatchEvent(new win.MouseEvent('mouseenter', { ...init, bubbles: false }));
    el.dispatchEvent(new win.MouseEvent('mousemove', init));
    return { ok: true, target: opts.target, name: accessibleName(el) };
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
    const behavior = opts.smooth === false ? 'instant' : 'smooth';
    if (opts.target) {
      const el = resolveTarget(opts.target);
      if (!el) return { ok: false, error: '未找到滚动目标元素: ' + opts.target };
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

  function resolveAbsUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || /^javascript:/i.test(s) || /^data:/i.test(s)) return s;
    try { return new URL(s, location.href).href; } catch (_) { return s; }
  }

  function tableToMarkdown(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const matrix = rows.map(tr =>
      Array.from(tr.children)
        .filter(c => c.tagName === 'TH' || c.tagName === 'TD')
        .map(cell => cleanText(cell.innerText || cell.textContent, 120).replace(/\|/g, '\\|'))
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
      if (node.id === '__wise-auto-fx-root' || node.id === '__wise-auto-som-root' || node.id === '__wise-auto-spotlight-root') return;
      const st = window.getComputedStyle(node);
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return;
      const tag = node.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const lvl = parseInt(tag[1], 10);
        const txt = cleanText(node.innerText || node.textContent, 300);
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
        const txt = cleanText(node.innerText || node.textContent, 800);
        if (txt) chunks.push('\n\n> ' + txt + '\n\n');
        return;
      }
      if (tag === 'PRE') {
        const codeEl = node.querySelector('code');
        const langMatch = codeEl && (codeEl.className || '').match(/language-([a-z0-9_+-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        chunks.push('\n\n```' + lang + '\n' + (node.innerText || node.textContent || '').trim() + '\n```\n\n');
        return;
      }
      if (tag === 'CODE') {
        chunks.push('`' + (node.textContent || '').trim() + '`');
        return;
      }
      if (tag === 'A' && node.getAttribute('href')) {
        const txt = cleanText(node.innerText || node.textContent, 160);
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
    if (opts.idle || opts.networkIdle) {
      const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs > 0 ? opts.settleMs : 350;
      const probe = window.__wiseProbe;
      const inflight = probe ? (probe.inflight || 0) : 0;
      const now = Date.now();
      const netIdleMs = probe ? (now - (probe.lastActivityAt || 0)) : settleMs;
      const domIdleMs = probe && probe.lastMutationAt ? (now - probe.lastMutationAt) : settleMs;
      const ready = document.readyState === 'complete';
      return {
        done: ready && inflight === 0 && netIdleMs >= settleMs && domIdleMs >= settleMs,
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
    if (opts.url) {
      const ok = location.href.toLowerCase().includes(String(opts.url).toLowerCase());
      return { done: ok, url: location.href };
    }
    if (opts.text) {
      const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      const ok = bodyText.toLowerCase().includes(String(opts.text).toLowerCase());
      return { done: ok };
    }
    if (opts.target) {
      const el = resolveTarget(opts.target);
      const wantHidden = opts.state === 'hidden';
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
    if (opts.from && !fromEl) return { ok: false, error: '未找到拖拽起点元素: ' + opts.from };
    if (opts.to && !toEl) return { ok: false, error: '未找到拖拽终点元素: ' + opts.to };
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
    if (!el) return { ok: false, error: '未找到高亮目标元素: ' + opts.target };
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
    if (opts.target && !targetEl) return { ok: false, error: '未找到上传目标元素: ' + opts.target };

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
      fx.highlight(highlightTarget, undefined, undefined, true);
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
    if (!el) return { ok: false, error: '未找到粘贴目标元素: ' + opts.target };
    if (el !== document.body && isVisible(el)) {
      ensureInView(el);
      fx.highlight(el, undefined, undefined, false);
    }
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const dt = typeof win.DataTransfer === 'function' ? new win.DataTransfer() : null;
    const filesSpec = Array.isArray(opts.files) ? opts.files : [];
    const pastedFiles = [];
    if (dt) {
      if (typeof opts.html === 'string' && opts.html.length > 0) {
        try { dt.setData('text/html', opts.html); } catch (_) {}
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

  window.__wiseAuto = {
    version: 5,
    snapshot,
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

    fn update(&self, action: &str, detail: Option<&str>) {
        if self.active {
            web_preview::emit_automation_state(&self.app, &self.label, true, action, detail);
        }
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

async fn call_runtime(
    webview: &tauri::Webview,
    method: &str,
    args: &Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    let args_json = serde_json::to_string(args).map_err(|e| e.to_string())?;
    let script = format!(
        "(function(){{ try {{ {runtime}; const res = window.__wiseAuto[{method_json}]({args_json}); return JSON.stringify(res); }} catch (e) {{ return JSON.stringify({{ ok: false, error: String(e && e.message || e) }}); }} }})()",
        runtime = WEB_AUTOMATION_RUNTIME_JS,
        method_json = serde_json::to_string(method).unwrap_or_else(|_| "\"\"".to_string()),
        args_json = args_json,
    );
    eval_webview_json(webview, &script, timeout_ms).await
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
async fn capture_native_screenshot(
    webview: &tauri::Webview,
    is_jpeg: bool,
    quality: f64,
    crop_rect: Option<(f64, f64, f64, f64)>,
) -> Result<(Vec<u8>, u32, u32), String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::{NSData, NSDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(Vec<u8>, u32, u32), String>>();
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
                    let result = (|| -> Result<(Vec<u8>, u32, u32), String> {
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
                        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
                            .ok_or_else(|| "无法创建位图表示".to_string())?;
                        let width = rep.pixelsWide().max(0) as u32;
                        let height = rep.pixelsHigh().max(0) as u32;
                        let data = if is_jpeg {
                            let key = NSString::from_str("NSImageCompressionFactor");
                            let val = NSNumber::new_f64(quality.clamp(0.1, 1.0));
                            let props: objc2::rc::Retained<NSDictionary<NSString, AnyObject>> =
                                objc2::msg_send![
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
                        let bytes = data.to_vec();
                        Ok((bytes, width, height))
                    })();
                    if let Ok(mut g) = tx_cb.lock() {
                        if let Some(s) = g.take() {
                            let _ = s.send(result);
                        }
                    }
                });
                let cfg_ptr: *mut AnyObject = if let Some((x, y, w, h)) = crop_rect {
                    if let Some(cls) = objc2::runtime::AnyClass::get(c"WKSnapshotConfiguration") {
                        let alloc: *mut AnyObject = objc2::msg_send![cls, alloc];
                        let cfg: *mut AnyObject = objc2::msg_send![alloc, init];
                        if !cfg.is_null() {
                            let rect = NSRect::new(
                                NSPoint::new(x.max(0.0), y.max(0.0)),
                                NSSize::new(w.max(1.0), h.max(1.0)),
                            );
                            let _: () = objc2::msg_send![cfg, setRect: rect];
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

    tokio::time::timeout(Duration::from_millis(8000), rx)
        .await
        .map_err(|_| "原生截图超时".to_string())?
        .map_err(|_| "原生截图回调异常关闭".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn capture_native_screenshot(
    _webview: &tauri::Webview,
    _is_jpeg: bool,
    _quality: f64,
    _crop_rect: Option<(f64, f64, f64, f64)>,
) -> Result<(Vec<u8>, u32, u32), String> {
    Err("当前平台的原生子 WebView 截图暂未支持，请使用 `wise browse screenshot`".to_string())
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

async fn handle_open(app: &AppHandle, body: &Value) -> CResult<Value> {
    let started = Instant::now();
    let wait = bool_field(body, &["wait"], true);
    let timeout_ms = u64_field(body, &["timeoutMs", "timeout"], DEFAULT_OPEN_WAIT_TIMEOUT_MS)
        .clamp(500, 60_000);

    // 如果指定了已有 tab label，直接导航该 tab（极速，无需走前端开新 tab）
    if let Some(tab) = target_tab_arg(body) {
        let label = web_preview::resolve_target_preview_label(app, Some(tab))
            .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
        let raw_url = str_field(body, &["url"])
            .ok_or_else(|| CollabError::invalid("缺少 url"))?;
        let normalized = if raw_url.contains("://") || raw_url.starts_with("about:") {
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
        wv.navigate(parsed)
            .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
        if wait {
            wait_for_webview_ready(&wv, &label, prev_finished, timeout_ms).await;
        }
        let state = read_basic_state(&wv).await;
        return Ok(json!({
            "opened": true,
            "label": label,
            "url": state.0,
            "title": state.1,
            "readyState": state.2,
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    // 否则走 open_web::dispatch 让 Wise 主窗口创建或聚焦对应标签页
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
        let tabs = web_preview::list_preview_tabs(app);
        if let Some(found) = tabs
            .iter()
            .find(|t| url_host_matches(&t.url, &requested_url))
            .or_else(|| tabs.iter().find(|t| t.active && !t.url.starts_with("about:blank")))
        {
            matched_label = Some(found.label.clone());
            if !found.loading {
                if let Ok(wv) = web_preview::preview_webview_checked(app, &found.label) {
                    let (url, title, ready) = read_basic_state(&wv).await;
                    if ready == "complete" || ready == "interactive" {
                        return Ok(json!({
                            "opened": true,
                            "label": found.label,
                            "url": url,
                            "title": title,
                            "readyState": ready,
                            "elapsedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    if let Some(label) = matched_label {
        if let Ok(wv) = web_preview::preview_webview_checked(app, &label) {
            let (url, title, ready) = read_basic_state(&wv).await;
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

async fn read_basic_state(wv: &tauri::Webview) -> (String, String, String) {
    if let Ok(val) = eval_webview_json(
        wv,
        "JSON.stringify({url:location.href,title:document.title||'',readyState:document.readyState})",
        1500,
    )
    .await
    {
        let url = val.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        let title = val.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let ready = val.get("readyState").and_then(Value::as_str).unwrap_or("").to_string();
        if !url.is_empty() {
            return (url, title, ready);
        }
    }
    let fallback_url = wv.url().map(|u| u.as_str().to_string()).unwrap_or_default();
    (fallback_url, String::new(), String::new())
}

async fn wait_for_webview_ready(
    wv: &tauri::Webview,
    label: &str,
    prev_finished_ms: u64,
    timeout_ms: u64,
) {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    // 给原生导航留一点启动窗口
    tokio::time::sleep(Duration::from_millis(120)).await;
    while Instant::now() < deadline {
        if web_preview::last_page_load_finished_ms(label) > prev_finished_ms {
            let (_, _, ready) = read_basic_state(wv).await;
            if ready == "complete" || ready == "interactive" {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
    }
}

async fn maybe_wait_for_target(
    wv: &tauri::Webview,
    label: &str,
    body: &Value,
) -> CResult<()> {
    let wait_ms = u64_field(body, &["waitMs", "wait"], 0).min(30_000);
    let Some(target) = str_field(body, &["target"]) else {
        return Ok(());
    };
    if wait_ms == 0 {
        return Ok(());
    }
    let start_gen = current_cancel_generation(label);
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    let wait_payload = json!({ "target": target });
    while Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return Err(CollabError::new(
                codes::INVALID_STATE,
                "用户已接管内置浏览器控制权",
            ));
        }
        if let Ok(res) = call_runtime(wv, "checkWait", &wait_payload, 1500).await {
            if res.get("done").and_then(Value::as_bool) == Some(true) {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
    }
    Ok(())
}

async fn run_single_action(
    app: &AppHandle,
    label: &str,
    wv: &tauri::Webview,
    action: &str,
    body: &Value,
) -> CResult<Value> {
    let timeout_ms = u64_field(body, &["timeoutMs", "timeout"], DEFAULT_EVAL_TIMEOUT_MS)
        .clamp(500, 60_000);
    match action {
        "snapshot" => {
            let res = call_runtime(wv, "snapshot", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "click" => {
            maybe_wait_for_target(wv, label, body).await?;
            let res = call_runtime(wv, "click", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "fill" => {
            maybe_wait_for_target(wv, label, body).await?;
            let res = call_runtime(wv, "fill", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "type" => {
            maybe_wait_for_target(wv, label, body).await?;
            let mut patched = body.clone();
            if let Some(obj) = patched.as_object_mut() {
                if !obj.contains_key("value") {
                    if let Some(t) = obj.get("text").cloned() {
                        obj.insert("value".to_string(), t);
                    }
                }
                obj.entry("append".to_string()).or_insert(Value::Bool(true));
            }
            let res = call_runtime(wv, "fill", &patched, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "select" => {
            maybe_wait_for_target(wv, label, body).await?;
            let res = call_runtime(wv, "select", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "press" | "key" => {
            let res = call_runtime(wv, "press", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "hover" => {
            maybe_wait_for_target(wv, label, body).await?;
            let res = call_runtime(wv, "hover", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "scroll" => {
            let res = call_runtime(wv, "scroll", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "drag" => {
            let res = call_runtime(wv, "drag", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "find" | "locate" => {
            let res = call_runtime(wv, "find", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "highlight" => {
            let res = call_runtime(wv, "highlight", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "upload" => {
            maybe_wait_for_target(wv, label, body).await?;
            let payload = build_upload_payload(body)?;
            let res = call_runtime(wv, "upload", &payload, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "paste" => {
            maybe_wait_for_target(wv, label, body).await?;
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
            let res = call_runtime(wv, "paste", &payload, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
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
            let expr = str_field(body, &["script", "expression", "code", "js"])
                .ok_or_else(|| CollabError::invalid("缺少 script/expression 参数"))?;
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
            let wait_timeout =
                u64_field(body, &["timeoutMs", "timeout"], DEFAULT_WAIT_TIMEOUT_MS)
                    .clamp(200, 60_000);
            let deadline = Instant::now() + Duration::from_millis(wait_timeout);
            let started = Instant::now();
            while Instant::now() < deadline {
                if current_cancel_generation(label) != start_gen {
                    return Err(CollabError::new(
                        codes::INVALID_STATE,
                        "用户已接管内置浏览器控制权",
                    ));
                }
                if let Ok(res) = call_runtime(wv, "checkWait", body, 2000).await {
                    if res.get("done").and_then(Value::as_bool) == Some(true) {
                        return Ok(json!({
                            "waited": true,
                            "label": label,
                            "elapsedMs": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                tokio::time::sleep(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
            }
            Err(CollabError::new(
                codes::INVALID_STATE,
                format!("等待条件超时（>{wait_timeout}ms）"),
            ))
        }
        "screenshot" => {
            let som = bool_field(body, &["som"], false);
            let is_jpeg = bool_field(body, &["jpeg", "jpg"], false)
                || str_field(body, &["format"])
                    .map(|f| f.eq_ignore_ascii_case("jpeg") || f.eq_ignore_ascii_case("jpg"))
                    .unwrap_or(false);
            let quality = body
                .get("quality")
                .and_then(Value::as_f64)
                .map(|q| if q > 1.0 { q / 100.0 } else { q })
                .unwrap_or(0.82);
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

            // 隐藏 FX 光标，按需开启 SoM 编号角标
            let _ = eval_webview_json(
                wv,
                "window.__wiseAuto && window.__wiseAuto.fx && window.__wiseAuto.fx.hide(); 'ok'",
                1000,
            )
            .await;
            if som {
                let _ = call_runtime(wv, "som", &json!(true), 3000).await;
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            let captured = capture_native_screenshot(wv, is_jpeg, quality, crop_rect).await;
            if som {
                let _ = call_runtime(wv, "som", &json!(false), 2000).await;
            }
            let _ = eval_webview_json(
                wv,
                "window.__wiseAuto && window.__wiseAuto.fx && window.__wiseAuto.fx.show(); 'ok'",
                1000,
            )
            .await;

            let (bytes, width, height) =
                captured.map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            std::fs::write(&out_path, &bytes)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, format!("写入截图文件失败：{e}")))?;
            Ok(json!({
                "label": label,
                "path": out_path.to_string_lossy(),
                "width": width,
                "height": height,
                "bytes": bytes.len(),
                "format": if is_jpeg { "jpeg" } else { "png" },
                "som": som,
                "cropped": crop_rect.is_some(),
            }))
        }
        "back" => {
            wv.eval("history.back()")
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
            Ok(json!({ "ok": true, "label": label, "action": "back" }))
        }
        "forward" => {
            wv.eval("history.forward()")
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
            Ok(json!({ "ok": true, "label": label, "action": "forward" }))
        }
        "reload" => {
            wv.eval("location.reload()")
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
            Ok(json!({ "ok": true, "label": label, "action": "reload" }))
        }
        "close" => {
            web_preview::web_preview_close(app.clone(), label.to_string())
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            Ok(json!({ "closed": true, "label": label }))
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
    let continue_on_error = bool_field(body, &["continueOnError"], false);
    let mut current_tab = target_tab_arg(body).map(str::to_string);
    let mut guard: Option<AutomationSessionGuard> = None;
    let mut tracked_gen: Option<(String, u64)> = None;
    let mut results: Vec<Value> = Vec::with_capacity(steps.len());
    let mut all_ok = true;

    for (idx, step) in steps.iter().enumerate() {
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
        let (action, step_body) = normalize_batch_step(step)?;
        if action == "open" {
            match handle_open(app, &step_body).await {
                Ok(val) => {
                    if let Some(lbl) = val.get("label").and_then(Value::as_str) {
                        current_tab = Some(lbl.to_string());
                        if guard.is_none() {
                            guard = Some(AutomationSessionGuard::start(
                                app,
                                lbl,
                                "batch",
                                Some("open"),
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
            continue;
        }

        let label = web_preview::resolve_target_preview_label(
            app,
            target_tab_arg(&step_body).or(current_tab.as_deref()),
        )
        .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
        if tracked_gen.as_ref().map(|(l, _)| l.as_str()) != Some(label.as_str()) {
            tracked_gen = Some((label.clone(), current_cancel_generation(&label)));
        }
        current_tab = Some(label.clone());
        let wv = web_preview::preview_webview_checked(app, &label)
            .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
        let detail = describe_action_detail(&action, &step_body);
        let total = steps.len();
        let progress_detail = match detail {
            Some(d) if total > 1 => Some(format!("{}/{total} · {d}", idx + 1)),
            None if total > 1 => Some(format!("{}/{total}", idx + 1)),
            other => other,
        };
        if let Some(ref g) = guard {
            g.update(&action, progress_detail.as_deref());
        } else {
            guard = Some(AutomationSessionGuard::start(
                app,
                &label,
                &action,
                progress_detail.as_deref(),
            ));
        }

        match run_single_action(app, &label, &wv, &action, &step_body).await {
            Ok(val) => {
                results.push(json!({
                    "index": idx,
                    "action": action,
                    "ok": true,
                    "elapsedMs": step_started.elapsed().as_millis() as u64,
                    "data": val,
                }));
            }
            Err(err) => {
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

    drop(guard);
    Ok(json!({
        "ok": all_ok,
        "label": current_tab,
        "count": results.len(),
        "elapsedMs": started.elapsed().as_millis() as u64,
        "steps": results,
    }))
}

/// 兼容简洁写法（如 `{"click":"@e3"}`、`{"fill":"@e2","value":"hi"}`、`{"wait":300}`）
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
        ("snapshot", "interactive"),
        ("screenshot", "som"),
        ("assert", "kind"),
        ("console", "level"),
        ("network", "filter"),
        ("diagnostics", "clear"),
        ("storage", "op"),
        ("cookies", "op"),
        ("dialog", "mode"),
        ("back", "noop"),
        ("forward", "noop"),
        ("reload", "noop"),
    ];
    for (key, mapped_field) in SHORTHANDS {
        if let Some(val) = obj.get(*key) {
            let mut body = step.clone();
            if let Some(m) = body.as_object_mut() {
                if *key == "wait" && val.is_string() {
                    m.insert("target".to_string(), val.clone());
                } else if *key == "wait" && val.is_u64() {
                    m.insert("ms".to_string(), val.clone());
                } else if *mapped_field != "noop" && !m.contains_key(*mapped_field) {
                    if *key != "snapshot" && *key != "screenshot" || val.is_boolean() {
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

/// 管理桥统一入口：`web.<subcommand>`。
pub async fn dispatch_management(app: &AppHandle, cmd: &str, body: Value) -> CResult<Value> {
    let sub = cmd.strip_prefix("web.").unwrap_or(cmd);
    match sub {
        "open" => handle_open(app, &body).await,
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
            let detail = describe_action_detail(sub, &body);
            let _guard = AutomationSessionGuard::start(app, &label, sub, detail.as_deref());
            run_single_action(app, &label, &wv, sub, &body).await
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
        let g0 = current_cancel_generation(lbl);
        let g1 = bump_cancel_generation(lbl);
        let g2 = bump_cancel_generation(lbl);
        assert_eq!(g1, g0.wrapping_add(1));
        assert_eq!(g2, g1.wrapping_add(1));
        assert_eq!(current_cancel_generation(lbl), g2);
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
}
