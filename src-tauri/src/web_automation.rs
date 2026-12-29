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
#[cfg(target_os = "macos")]
const SIGNAL_WAIT_SLICE_MS: u64 = 300;
#[cfg(not(target_os = "macos"))]
const RUNTIME_VERSION: u32 = 61;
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
  if (window.__wiseProbe && window.__wiseProbe.v === 15) return;
  const windowScrollTo = window.scrollTo, elementScrollTo = Element.prototype.scrollTo;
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
  // WKWebView bounds and pageZoom can arrive several frames apart. A
  // provisional zoom may double the viewport height before the host fits it.
  let viewportChanged = performance.now(), viewportConfirmed = false;
  let previousHeight = innerHeight, resizingUntil = 0;
  window.addEventListener('resize', event => {
    if (event.isTrusted) {
      viewportChanged = performance.now();
      if (viewportChanged < 120 && innerHeight > previousHeight * 1.5) {
        resizingUntil = viewportChanged + 56;
      } else if (innerHeight * 1.5 < previousHeight) {
        resizingUntil = 0;
      }
      previousHeight = innerHeight;
      viewportConfirmed = false;
    }
  });
  // readyState becomes interactive BEFORE deferred scripts run. Record the
  // real document events, including on WebKit without Navigation Timing 2.
  const spaWaiters = new Set();
  function notifySpaWaiters() {
    if (!spaWaiters.size) return;
    for (const cb of Array.from(spaWaiters)) {
      try { cb(); } catch (_) {}
    }
  }
  let domReady = false, loadReady = false;
  document.addEventListener('DOMContentLoaded', event => {
    if (event.isTrusted && event.target === document) {
      domReady = true;
      notifySpaWaiters();
    }
  }, true);
  window.addEventListener('load', event => {
    if (event.isTrusted && event.target === document) {
      loadReady = true;
      notifySpaWaiters();
    }
  });
  // WebKit may publish a provisional URL while JS still runs in the old
  // document. Same-URL reloads do not even change the URL. Observe the
  // browser's navigation event without intercepting it or delaying BFCache.
  let departure = null;
  if (window.navigation?.addEventListener) {
    window.navigation.addEventListener('navigate', event => {
      if (!event.isTrusted) return;
      departure = !event.destination.sameDocument && event.downloadRequest == null ? event : null;
    }, true);
    const reset = event => { if (event.isTrusted) departure = null; };
    window.navigation.addEventListener('navigatesuccess', reset, true);
    window.addEventListener('pageshow', event => { if (event.persisted) reset(event); }, true);
  }
  const documentKey = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const probe = {
    v: 15,
    documentKey,
    waitSpaSettled(maxMs = 1200) {
      const start = performance.now();
      const budget = Math.max(1, Number(maxMs) || 1200);
      return new Promise(resolve => {
        let timer;
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          spaWaiters.delete(check);
          resolve(ok);
        };
        const check = () => {
          if (done) return;
          const elapsed = performance.now() - start;
          const body = document.body;
          const inflight = activeInflightCount(Date.now());
          const busy = !!body?.querySelector('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])');
          const rendered = !!body?.childElementCount && (probe.lastRenderAt >= (probe.lastNavAt || 0) || !probe.lastNavAt);
          const quiet = Date.now() - Math.max(probe.lastRenderAt || 0, probe.lastNavAt || 0);
          const complete = document.readyState === 'complete';
          if ((inflight === 0 && !busy && quiet >= 32 && (rendered || (complete && elapsed >= 120)))
              || (complete && elapsed >= 700)) {
            finish(true);
            return;
          }
          const remaining = budget - elapsed;
          if (remaining <= 0) { finish(false); return; }
          clearTimeout(timer);
          let nextDelay = remaining;
          if (inflight === 0 && !busy && quiet < 32) nextDelay = Math.min(nextDelay, 32 - quiet + 2);
          else if (inflight === 0 && !busy && !rendered && complete && elapsed < 120) nextDelay = Math.min(nextDelay, 120 - elapsed + 2);
          else if (complete && elapsed < 700) nextDelay = Math.min(nextDelay, 700 - elapsed + 2);
          timer = setTimeout(check, Math.max(4, Math.min(remaining, nextDelay)));
        };
        spaWaiters.add(check);
        check();
      });
    },
    waitOpenMilestone(milestone = 'auto', maxMs = 400) {
      const start = performance.now();
      const budget = Math.max(1, Number(maxMs) || 400);
      return new Promise(resolve => {
        let timer;
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          spaWaiters.delete(check);
          resolve(ok);
        };
        const check = () => {
          if (done) return;
          const elapsed = performance.now() - start;
          const st = probe.openState();
          const complete = document.readyState === 'complete';
          const hit = !st.pending && (
            milestone === 'load' ? (complete && st.loadReady)
            : milestone === 'domcontentloaded' ? (st.domReady || complete)
            : (complete || st.staticReady || (document.readyState === 'interactive' && st.domReady && Boolean(document.body?.childElementCount)))
          );
          if (hit) { finish(true); return; }
          const remaining = budget - elapsed;
          if (remaining <= 0) { finish(false); return; }
          clearTimeout(timer);
          timer = setTimeout(check, Math.min(remaining, 80));
        };
        spaWaiters.add(check);
        check();
      });
    },
    openState() {
      let staticReady = false;
      const complete = loadReady && document.readyState === 'complete';
      // On complete pages only inspect a fresh destination, not the
      // current page after every local action or keyboard event.
      if (domReady && (complete ? !window.__wiseAuto :
          document.readyState === 'interactive' && document.images.length) &&
          !document.scripts.length && !window.onload && !activeInflightCount(Date.now()) &&
          document.fonts?.status !== 'loading' &&
          !document.querySelector('iframe,frame,object,embed,[onload],[onerror],[aria-busy="true"],[role="progressbar"],progress:not([value]),link[rel~="stylesheet"]:not([disabled]),meta[http-equiv="refresh" i]')) {
        let eligible = complete;
        for (let i = 0; !eligible && i < Math.min(document.images.length, 32); i++) {
          const image = document.images[i];
          eligible = !image.complete && image.loading !== 'lazy' && !!(image.currentSrc || image.src);
        }
        if (eligible) {
          const control = document.querySelector('a[href],button:enabled,input:enabled:not([type=hidden]),select:enabled,textarea:enabled');
          staticReady = !!control && !control.closest('[hidden],[inert],[aria-disabled="true"]') &&
            !!control.getClientRects().length && getComputedStyle(control).visibility === 'visible';
        }
      }
      const pending = !!departure && !departure.defaultPrevented && !departure.signal.aborted;
      return {documentKey, domReady, loadReady, staticReady, pending,
        routeSeq:probe.routeSeq, routeStatus:routeWatch?.status() || '', routeScope:routeWatch?.scope};
    },
    viewportChanging(stableFrame = false) {
      const now = performance.now();
      // Identical measurements across a frame can release the preflight
      // sooner, even if resizing the host just produced another event.
      if (stableFrame && now - viewportChanged >= 12) viewportConfirmed = true;
      return now < 48 || now < resizingUntil || (!viewportConfirmed && now - viewportChanged < 28);
    },
    // Compare with the original methods before page scripts can wrap them.
    // Window.scrollTo is an own property even on an unmodified WebView.
    canDriveScroll(scroller) {
      return scroller.scrollTo === (scroller === window ? windowScrollTo : elementScrollTo);
    },
    console: [],
    errors: [],
    network: [],
    dialogs: [],
    dialogPolicy: null,
    inflight: 0,
    navSeq: 0,
    routeSeq: 0,
    lastNavAt: 0,
    lastRenderAt: 0,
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
  // Only arm the extra observer for an action that can navigate. It starts
  // before dispatch so a renderer can patch the row just before pushState
  // in the same task. Record identities stay local to the page.
  let routeWatch = null;
  const recordKeys = ['data-row-key','data-record-id','data-row-id','data-item-id'];
  const recordSelector = recordKeys.map(key => '[' + key + ']').join(',');
  // Treat a single changed URL component as an ID only if the old record
  // confirms it. DOM keys are literal, case-sensitive strings.
  function routeIds(previous, next) {
    const before = new URL(previous), after = new URL(next);
    const changes = [];
    for (const field of ['pathname','hash']) {
      if (before[field] === after[field]) continue;
      if (field === 'hash' && !before.hash.startsWith('#/')) continue;
      const left = before[field].split('/'), right = after[field].split('/');
      if (left.length !== right.length) return;
      for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) changes.push([decodeURIComponent(left[i]),decodeURIComponent(right[i])]);
      }
    }
    for (const [name, value] of before.searchParams) {
      if (!/(?:^id$|Id$|ID$|[_-]id$)/.test(name)) continue;
      const values = after.searchParams.getAll(name);
      if (values.length === 1 && values[0] !== value && before.searchParams.getAll(name).length === 1) {
        changes.push([value,values[0]]);
      }
    }
    if (changes.length === 1 && changes[0].every(Boolean)) return changes[0];
  }

  function armRoute(follow) {
    routeWatch?.dispose();
    if (!document.documentElement || typeof MutationObserver !== 'function') return;
    const initial = probe.routeSeq;
    const previousUrl = location.href;
    const primary = 'main,[role="main"],dialog[open],[role="dialog"]';
    const keyed = recordSelector + ',[role="row"][aria-rowindex]';
    const loading = '[aria-busy="true"],[role="progressbar"]:not([aria-valuenow]),progress:not([value])';
    const skip = '[id^="__wise-auto-"],script,style,template,head,nav,[role="navigation"],[role="status"],[role="timer"],[role="progressbar"]';
    const hidden = '[hidden],[aria-hidden="true"],[inert]';
    let active = false, lastChange = null, expiry, wake, binding;

    // Defer all record lookup until history actually changes. In a batch
    // the next locator disambiguates multiple editors and opaque routes.
    function bindRecord() {
      let ids;
      try { ids = routeIds(previousUrl,location.href); } catch (_) {}
      const target = follow?.locate();
      let row = target?.closest(recordSelector);
      const targeted = !!row;
      if (!row && ids) {
        const selector = recordKeys.map(key => '[' + key + '="' + CSS.escape(ids[0]) + '"]').join(',');
        const matches = (document.querySelector(primary) || document).querySelectorAll(selector);
        if (matches.length !== 1) return;
        row = matches[0];
        if (row.closest(skip + ',' + hidden) || !row.getClientRects().length) return;
        // A list can retain the source row when a detail panel opens.
        if (row.matches('tr,li,[role="row"],[role="listitem"]')) return;
      }
      if (!row || row.getRootNode() !== document) return;
      const attr = recordKeys.find(key => row.getAttribute(key));
      if (!attr) return;
      const old = row.getAttribute(attr);
      const expected = ids && old === ids[0] ? ids[1] : null;
      return {row, attr, expected, ids, targeted, parent:row.parentElement, id:row.id};
    }
    function currentRecord() {
      if (binding.row.isConnected && !binding.row.closest(hidden)) return binding.row;
      if (binding.targeted) return follow.locate()?.closest(recordSelector);
      if (binding.id) return document.getElementById(binding.id);
      const selector = '[' + binding.attr + '="' + CSS.escape(binding.expected) + '"]';
      const matches = binding.parent?.querySelectorAll(selector);
      if (matches?.length === 1) return matches[0];
    }
    // A renderer can commit before pushState in the same event handler.
    // Recover the original ID from the queued mutation, including a keyed
    // replacement whose old node has already left the document.
    function recoverRouteId(records, row) {
      const {ids, attr} = binding;
      if (!ids || binding.expected) return;
      for (const record of records) {
        if (record.target === row && record.attributeName === attr && record.oldValue === ids[0]) {
          binding.expected = ids[1];
          return;
        }
        if (record.type === 'childList' && record.removedNodes.length === 1 &&
            record.addedNodes.length === 1 && record.addedNodes[0] === row &&
            record.removedNodes[0].getAttribute?.(attr) === ids[0]) {
          binding.expected = ids[1];
          return;
        }
      }
    }
    function recordUpdated(record, row) {
      if (record.attributeName === 'aria-busy' || !row.contains(record.target)) return false;
      const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (node?.closest(skip + ',' + hidden)) return false;
      if (record.type === 'attributes') return record.target === row && record.attributeName === binding.attr;
      // A loading placeholder can be the only mutation on an old editor.
      // Ignore it even when the router uses an opaque, non-ID address.
      const added = record.type === 'characterData' ? [record.target] : record.addedNodes;
      for (const child of added) {
        if (child.nodeType === 1 && child.matches(skip + ',' + hidden)) continue;
        const text = child.textContent?.trim();
        if (text && /^(?:loading|please wait|加载中|正在加载|请稍候)[.…。\s]*$/i.test(text)) continue;
        if (text || child.nodeType === 1) return true;
      }
      return false;
    }
    const observer = new MutationObserver(records => {
      if (!active || initial + 1 !== probe.routeSeq) return;
      if (binding) {
        const row = currentRecord();
        if (!row || row.closest(hidden)) return;
        const replaced = row !== binding.row;
        binding.row = row;
        recoverRouteId(records,row);
        // An unrelated ticker must neither confirm a commit nor reset the
        // quiet window after the correct row has already arrived.
        const touched = replaced || records.some(record => recordUpdated(record,row) ||
          (record.type === 'childList' && Array.from(record.addedNodes).some(child => child.contains(row))));
        if (touched) lastChange = performance.now();
        if (touched || records.some(record => record.attributeName === 'aria-busy')) wake?.();
        return;
      }
      const main = document.querySelector(primary);
      for (const record of records) {
        let node=record.target;
        if (node.nodeType!==1) node=node.parentElement;
        if (!node?.isConnected || node.closest(skip)) continue;
        if (record.type==='attributes' && record.attributeName==='aria-busy') continue;
        if (record.type==='childList') {
          let changed=false;
          for (const child of record.addedNodes) {
            if (child.nodeType===3 && child.data.trim()) {changed=true;break;}
            if (child.nodeType===1 && !child.matches(skip)) {node=child;changed=true;break;}
          }
          if (!changed) continue;
        }
        const region=node.closest(primary);
        if (main ? !region && !node.contains(main) :
            node.closest('header,footer,aside,[role="banner"],[role="contentinfo"]')) continue;
        if (node.closest('[hidden],[aria-hidden="true"],[inert]')) continue;
        if (!node.closest(keyed) &&
            (region || document.body)?.querySelector(keyed) &&
            !node.querySelector(keyed) &&
            node.closest('h1,h2,h3,h4,h5,h6,[role="heading"],header,button,a,[role="button"],[role="tab"]')) continue;
        lastChange=performance.now();
        break;
      }
      wake?.();
    });
    const refresh = ms => { clearTimeout(expiry); expiry=setTimeout(dispose,ms); };
    function dispose() {
      clearTimeout(expiry);
      observer.disconnect();
      if (routeWatch===job) routeWatch=null;
      wake?.();
    }
    function status() {
      if (!active) return '';
      if (routeWatch!==job || initial+1!==probe.routeSeq || probe.lastNavUrl!==location.href) return 'changed';
      if (binding) {
        const row = binding.row;
        const key = row.getAttribute(binding.attr);
        if (!row.isConnected || !key || row.closest(hidden) ||
            (binding.expected && key !== binding.expected)) return 'waiting';
      }
      if (lastChange===null || performance.now()-lastChange<12 || activeInflightCount(Date.now())) return 'waiting';
      for (const el of document.querySelectorAll(loading)) {
        const owner = binding && el.closest(recordSelector);
        if (owner && !owner.contains(binding.row) && !binding.row.contains(owner)) continue;
        if (el.closest(hidden) || !el.getClientRects().length) continue;
        const style=getComputedStyle(el);
        if (style.visibility!=='hidden' && style.visibility!=='collapse' && style.opacity!=='0') return 'waiting';
      }
      if (binding?.targeted && !job.scope) {
        const target = follow.locate();
        if (!target || target.closest(recordSelector) !== binding.row) return 'waiting';
        job.scope = follow.pin(target);
      }
      return 'ready';
    }
    function wait(ms) {
      refresh(1500);
      return new Promise(resolve => {
        let timer;
        const deadline=performance.now()+ms;
        const check=()=>{
          clearTimeout(timer);
          const remaining=deadline-performance.now();
          if (remaining<=0 || status()!=='waiting') { wake=null; resolve(); return; }
          const quiet=lastChange===null ? 0 : 12-(performance.now()-lastChange);
          timer=setTimeout(check,Math.min(remaining,quiet>0?Math.ceil(quiet):64));
        };
        wake=check;
        check();
      });
    }
    const job=routeWatch={
      dispose,wait,
      status() {
        const result=status();
        if (result==='waiting') refresh(1500);
        return result;
      },
      changed() {
        active=true;
        if (location.hash && previousUrl.split('#')[0] === location.href.split('#')[0]) {
          let id = location.hash.slice(1);
          try { id = decodeURIComponent(id); } catch (_) {}
          if (document.getElementById(id) || document.getElementsByName(id).length) lastChange = performance.now();
        }
        if (lastChange === null && initial + 1 === probe.routeSeq) binding = bindRecord();
        refresh(1500);
        wake?.();
      },
      notify() {
        if (!active) return;
        if (lastChange!==null) lastChange=performance.now();
        wake?.();
      },
    };
    observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeOldValue:true,
      attributeFilter:['data-row-key','data-record-id','data-row-id','data-item-id','aria-rowindex','aria-busy','aria-hidden','hidden','inert',
        'aria-label','aria-selected','aria-checked','aria-expanded']});
    refresh(750);
  }
  probe.armRoute = armRoute;
  probe.waitRoute = ms => routeWatch?.wait(ms);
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
            routeWatch?.notify();
            probe.inflight = activeReqs.size;
            probe.lastActivityAt = Date.now();
            notifySpaWaiters();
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
            routeWatch?.notify();
            probe.inflight = activeReqs.size;
            probe.lastActivityAt = Date.now();
            notifySpaWaiters();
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
          routeWatch?.notify();
          probe.inflight = activeReqs.size;
          probe.lastActivityAt = Date.now();
          notifySpaWaiters();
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
          probe.lastRenderAt = Date.now();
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
            notifySpaWaiters();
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
    function routeChanged() {
      probe.routeSeq++;
      try { routeWatch?.changed(); } catch (_) {}
      // A broken page hook must never break history.pushState itself.
      try { window.__wiseAuto?.routeChanged?.(); } catch (_) {}
    }
    const recordSpaNav = () => {
      // Updating history metadata at the same address is not a route change.
      const changed = location.href !== probe.lastNavUrl;
      probe.navSeq = (probe.navSeq || 0) + 1;
      probe.lastNavAt = Date.now();
      probe.lastNavUrl = location.href;
      probe.lastActivityAt = Date.now();
      if (changed) routeChanged();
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
    window.addEventListener('pagehide', routeChanged, true);
  } catch (_) {}
  // 支持在子 WebView 焦点内按真实 Esc 键直接中止 AI 自动操作并接管控制权
  window.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape' && ev.isTrusted) {
      probe.userEscAt = Date.now();
      try { window.__wiseAuto?.takeover?.(); } catch (_) {}
    }
  }, true);
  // Install before page capture handlers. No event history is collected.
  // Only a pending host click can arm the short-lived coordinate guard.
  let guard;
  probe.guardClick = fn => {
    guard = fn;
    return () => { if (guard === fn) guard = null; };
  };
  for (const type of ['pointerdown','mousedown','pointerup','mouseup','click','dblclick']) {
    window.addEventListener(type,e=>{ if (guard && e.isTrusted) guard(e); },true);
  }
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
    if let Ok(mut m) = runtime_userscript_installed().lock() {
        m.remove(label);
    }
    if let Ok(mut m) = tab_execution_locks().lock() {
        m.remove(label);
    }
}

pub(crate) fn on_webview_process_terminated(label: &str) {
    if let Ok(mut m) = runtime_injected_epochs().lock() {
        m.remove(label);
    }
    bump_cancel_generation(label);
}

/// 注入到子 webview 内的轻量级零依赖自动化运行时（幂等安装，Shadow DOM 隔离 FX 浮层）。
const WEB_AUTOMATION_RUNTIME_JS: &str = r##"
(() => {
  if (window.__wiseAuto && window.__wiseAuto.version === 61) return true;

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
    indexedRefs: new Map(),
    refByElement: new WeakMap(),
    refPrefix: '@e' + (typeof wiseDocumentScope === 'string' ? wiseDocumentScope : ''),
    nextRef: 1,
    takeoverSeq: 0,
    revokedBefore: 0,
    wake: null,
    refMeta: new Map(),
    snapshots: new Map(),
    lastSnapshotUrl: '',
    fxTimer: null,
    ripple: null,
    scrolling: null,
  };

  function cleanText(s, maxLen = 140) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > maxLen ? t.slice(0, maxLen - 1) + '…' : t;
  }

  function ownerWin(el) {
    return (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
  }

  // Frame contents start inside the border and padding. Keep CSS pixels in the
  // owning frame until projecting to top-level WebView coordinates.
  function frameGeometry(frame, rect = frame.getBoundingClientRect()) {
    const style = ownerWin(frame).getComputedStyle(frame);
    const sx = rect.width / (frame.offsetWidth || 1);
    const sy = rect.height / (frame.offsetHeight || 1);
    return {
      x: rect.left + sx * (frame.clientLeft + (parseFloat(style.paddingLeft) || 0)),
      y: rect.top + sy * (frame.clientTop + (parseFloat(style.paddingTop) || 0)),
      sx, sy,
    };
  }

  function getViewportRect(el, preRect) {
    if (!el || !el.getBoundingClientRect) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    const r = preRect || el.getBoundingClientRect();
    let win = ownerWin(el);
    if (win === window) return r;
    let { left, top, width, height } = r;
    while (win && win !== window && win.frameElement) {
      const frame = win.frameElement;
      const g = frameGeometry(frame);
      left = g.x + left * g.sx;
      top = g.y + top * g.sy;
      width *= g.sx;
      height *= g.sy;
      win = ownerWin(frame);
    }
    return { left, top, width, height, right: left + width, bottom: top + height };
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

  function isInteractive(el, cachedStyle, cachedRect, emittedSet, styleCache) {
    if (!el || el.nodeType !== 1) return false;
    if (isNativeInteractive(el)) return true;
    const win = ownerWin(el);
    let style = cachedStyle || styleCache?.get(el);
    if (!style) {
      style = win.getComputedStyle(el);
      styleCache?.set(el, style);
    }
    if (style && style.cursor === 'pointer') {
      // 跳过从父元素继承 cursor:pointer 的内部包裹节点（电商商品卡片常见 5-10 层嵌套 div/span）
      if (hasInteractiveAncestor(el, emittedSet)) return false;
      const parent = el.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement) {
        let ps = styleCache?.get(parent);
        if (!ps) {
          ps = ownerWin(parent).getComputedStyle(parent);
          styleCache?.set(parent, ps);
        }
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

  // A counter deep inside a grid also changes the text of all ancestors.
  // Read only enough of a large container to reproduce cleanText's prefix.
  // TreeWalker follows the same text order as textContent without a layout.
  function nameText(el) {
    if (el.tagName !== 'BODY' && el.childElementCount < 64) return cleanText(el.textContent);
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = '', threshold = 160;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      text += node.data;
      if (text.length >= threshold) {
        const prefix = cleanText(text, 141);
        if (prefix.length > 140) return cleanText(prefix);
        threshold = text.length + 160;
      }
    }
    return cleanText(text);
  }

  // Each synchronous read has an independent label map for each tree.
  // Keep label nodes rather than strings so text is always read live.
  function labelsById(root) {
    const labels = new Map();
    for (const label of root.querySelectorAll('label[for]')) {
      if (!labels.has(label.htmlFor)) labels.set(label.htmlFor, label);
    }
    return labels;
  }

  function nameReader() {
    const trees = new WeakMap();
    return el => {
      if (!el.id || !['INPUT','TEXTAREA','SELECT'].includes(el.tagName)) return accessibleName(el);
      const root = el.getRootNode();
      if (!trees.has(root)) trees.set(root, labelsById(root));
      return accessibleName(el, trees.get(root));
    };
  }

  function fieldPreview(el) {
    if (el.tagName === 'INPUT' && (el.type === 'password' || el.type === 'file' ||
        /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:$|\s)/i.test(el.autocomplete))) {
      return el.value ? '••••' : '';
    }
    return cleanText(el.value, 80);
  }

  // A wrapping label may contain a full select, textarea or datalist.
  // Option text and prefilled values do not identify the field.
  function fieldLabel(label) {
    if (!label.childElementCount) return cleanText(label.textContent);
    const walker = label.ownerDocument.createTreeWalker(label, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return node.matches('input,textarea,select,datalist,button,script,style,[aria-hidden="true" i],[hidden]')
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) text += node.data;
    return cleanText(text);
  }

  function accessibleName(el, labels) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return cleanText(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => {
        const ref = el.getRootNode().getElementById(id);
        return ref ? ref.textContent : '';
      }).filter(Boolean);
      if (parts.length) return cleanText(parts.join(' '));
    }
    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      try {
        const lbl = labels ? labels.get(el.id) : el.getRootNode().querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) {
          const text = fieldLabel(lbl);
          if (text) return text;
        }
      } catch (_) {}
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      const parentLabel = el.closest && el.closest('label');
      if (parentLabel && parentLabel !== el) {
        const t = fieldLabel(parentLabel);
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
    const txt = nameText(el);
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

  // Cache only tree membership. Geometry, control state and names are
  // sampled on every read, including value changes without DOM mutations.
  let readTree;
  function clearReadTree() {
    if (!readTree) return;
    clearTimeout(readTree.timer);
    readTree.observer.disconnect();
    readTree = null;
  }

  function invalidateReadTree(records) {
    for (const record of records) {
      if (record.type === 'attributes') return clearReadTree();
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) if (node.nodeType !== Node.TEXT_NODE) return clearReadTree();
      }
    }
  }

  function readElements(root, limit) {
    if (readTree?.root === root && readTree.limit === limit) {
      invalidateReadTree(readTree.observer.takeRecords());
      // Attaching an open shadow root emits no mutation on its host.
      if (readTree && !readTree.nodes.some(el => el.shadowRoot)) return readTree.nodes;
      clearReadTree();
    }
    const nodes = [];
    collectElements(root, nodes, limit);
    // Frames can navigate independently. Keep multi-root trees on the
    // traversal path so replacing a document can never leave stale handles.
    if (nodes.length >= 512 && nodes.length <= 50000 &&
        !nodes.some(el => el.shadowRoot || el.tagName === 'IFRAME')) {
      clearReadTree();
      const observer = new MutationObserver(invalidateReadTree);
      observer.observe(root, {childList:true, subtree:true, attributes:true,
        attributeFilter:['style','id','hidden']});
      readTree = {root, limit, nodes, observer, timer:setTimeout(clearReadTree, 2000)};
    }
    return nodes;
  }

  // A rectangle on screen may be clipped by a scrollport, frame or
  // shadow ancestor. Share each ancestor measurement for one synchronous read.
  function viewportReader(styleCache) {
    const cache = new WeakMap();
    const width = innerWidth, height = innerHeight;
    function getStyle(node) {
      let s = styleCache?.get(node);
      if (!s) {
        s = ownerWin(node).getComputedStyle(node);
        styleCache?.set(node, s);
      }
      return s;
    }
    function bounds(node) {
      let clip = cache.get(node);
      if (clip) return clip;
      const style = getStyle(node);
      const frame = node.tagName === 'IFRAME';
      const x = frame || style.overflowX !== 'visible';
      const y = frame || style.overflowY !== 'visible';
      clip = { hidden:style.opacity === '0', fixed:style.position === 'fixed',
        left:-Infinity, right:Infinity, top:-Infinity, bottom:Infinity };
      if (frame && node.contentDocument) {
        // A nested frame's local border box is relative to its parent frame.
        const g = frameGeometry(node, getViewportRect(node));
        clip.left = g.x;
        clip.top = g.y;
        clip.right = g.x + node.contentWindow.innerWidth * g.sx;
        clip.bottom = g.y + node.contentWindow.innerHeight * g.sy;
      } else if ((x || y) && style.display !== 'contents' && style.display !== 'inline') {
        const r = getViewportRect(node);
        const sx = node.offsetWidth ? r.width / node.offsetWidth : 1;
        const sy = node.offsetHeight ? r.height / node.offsetHeight : 1;
        if (x) {
          clip.left = r.left + node.clientLeft * sx;
          clip.right = clip.left + node.clientWidth * sx;
        }
        if (y) {
          clip.top = r.top + node.clientTop * sy;
          clip.bottom = clip.top + node.clientHeight * sy;
        }
      }
      cache.set(node, clip);
      return clip;
    }
    return (el, r, style) => {
      let left = Math.max(0, r.left), top = Math.max(0, r.top);
      let right = Math.min(width, r.right), bottom = Math.min(height, r.bottom);
      if (right <= left || bottom <= top) return null;
      let fixed = style.position === 'fixed' && !el.offsetParent;
      for (let node = el; node;) {
        node = node.assignedSlot || node.parentElement || node.getRootNode().host || ownerWin(node).frameElement;
        if (!node) break;
        const clip = bounds(node);
        if (clip.hidden) return null;
        if (node.tagName === 'IFRAME') fixed = false;
        if (!fixed) {
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.bottom);
          if (right <= left || bottom <= top) return null;
        }
        if (clip.fixed && !node.offsetParent) fixed = true;
      }
      return {left,top,right,bottom,width:right-left,height:bottom-top};
    };
  }

  // Use native selector filtering. Only crossing a shadow/iframe boundary
  // requires a walk. A form may reuse the roots until a handler changes the DOM.
  function queryRoots(scope) {
    if (scope?.roots && !scope.observer.takeRecords().length) return scope.roots;
    const roots = [scope?.boundary || document];
    scope?.observer?.disconnect();
    for (const root of roots) {
      scope?.observer?.observe(root, { childList: true, subtree: true });
      const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = root.nodeType === 1 ? root : walker.nextNode(); node; node = walker.nextNode()) {
        if (node.shadowRoot && !node.id.startsWith('__wise-auto-')) roots.push(node.shadowRoot);
        if (node.tagName === 'IFRAME' && node.contentDocument) roots.push(node.contentDocument);
      }
    }
    if (scope?.observer) scope.roots = roots;
    return roots;
  }

  function candidates(selector, scope) {
    const roots = queryRoots(scope);
    if (roots.length === 1) return roots[0].querySelectorAll(selector);
    return roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
  }

  function deepQuerySelector(selector) {
    try {
      const direct = document.querySelector(selector);
      if (direct) return direct;
      for (const root of queryRoots()) {
        if (root === document) continue;
        const found = root.querySelector(selector);
        if (found) return found;
      }
    } catch (_) {}
    return null;
  }

  // Virtualized grids can reuse a live button with the same text for a
  // different record. Include the closest keyed row in its identity.
  function recordIdentity(el) {
    let row;
    for (let node = el; node;) {
      row = node.closest('[data-row-key],[data-record-id],[data-row-id],[data-item-id],[role="row"][aria-rowindex]');
      if (row) break;
      const root = node.getRootNode();
      node = root.host || root.defaultView?.frameElement;
    }
    if (!row) return null;
    for (const key of ['data-row-key','data-record-id','data-row-id','data-item-id','aria-rowindex']) {
      const value = row.getAttribute(key);
      if (value) return key + '=' + value;
    }
    return null;
  }

  // A ref belongs to an element and its action, not its rank in the latest
  // viewport. Never recycle a number in this document, even after a filtered
  // snapshot. Weak keys let old pages of a virtual list be collected.
  function matchesIdentity(node, meta, role, name) {
    if (node.getRootNode() !== meta.root || node.localName !== meta.tag ||
        role !== meta.role || node.id !== meta.id || recordIdentity(node) !== meta.record ||
        (node.tagName === 'INPUT' && node.type !== meta.inputType) ||
        (node.getAttribute('data-testid') || node.getAttribute('data-test')) !== meta.testId ||
        node.getAttribute('href') !== meta.href || node.getAttribute('name') !== meta.field) return false;
    return !meta.namedAction || (name ?? accessibleName(node)) === meta.baseName;
  }

  function actionIdentity(el, role, baseName) {
    const namedAction = ['button', 'link', 'menuitem', 'tab', 'option'].includes(role);
    if (namedAction && baseName === undefined) baseName = accessibleName(el);
    return {
      role, baseName, root: el.getRootNode(), tag: el.localName, namedAction,
      inputType: el.tagName === 'INPUT' ? el.type : undefined,
      id: el.id, testId: el.getAttribute('data-testid') || el.getAttribute('data-test'),
      href: el.getAttribute('href'), field: el.getAttribute('name'), record: recordIdentity(el),
    };
  }

  function rememberRef(el, role, name, baseName = name, guard) {
    const previous = state.refByElement.get(el);
    let meta;
    if (previous && previous.guard?.region === guard?.region &&
        (!guard || (previous.guard.ref === guard.ref && previous.guard.spec.selector === guard.spec.selector &&
          previous.guard.spec.text === guard.spec.text && previous.guard.spec.also?.text === guard.spec.also?.text &&
          previous.guard.anchor === guard.anchor && previous.guard.second === guard.second)) &&
        (!previous.owner || formOwner(el) === previous.owner) &&
        matchesIdentity(el, previous, role, baseName)) {
      meta = previous;
      meta.name = name;
      meta.baseName = baseName;
    } else {
      if (previous) {
        state.refs.delete(previous.ref);
        state.refMeta.delete(previous.ref);
      }
      meta = { ...actionIdentity(el, role, baseName), ref: state.refPrefix + state.nextRef++, name, guard };
      // A text field can be rebound to a different question without changing
      // its tag or id. The current typed value is not part of the identity.
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        meta.namedAction = true;
        meta.owner = formOwner(el);
      }
      state.refByElement.set(el, meta);
    }
    state.refs.set(meta.ref, el);
    state.refMeta.set(meta.ref, meta);
    return meta.ref;
  }

  function resolveRef(ref) {
    const row = state.indexedRefs.get(ref);
    if (row) return indexedRegionValid(row) ? row.region : null;
    const el = state.refs.get(ref);
    const meta = state.refMeta.get(ref);
    if (!meta || (meta.guard && !regionValid(meta.guard))) return null;
    // Elements in an old frame document can remain isConnected after a
    // navigation. Validate the whole chain before reusing or recovering one.
    for (let doc = el?.ownerDocument; doc && doc !== document;) {
      const frame = doc.defaultView?.frameElement;
      if (!frame?.isConnected || frame.contentDocument !== doc) return null;
      doc = frame.ownerDocument;
    }
    if (el?.isConnected) {
      if (meta.guard && !belongsToRegion(el,meta.guard)) return null;
      if (meta.owner && formOwner(el) !== meta.owner) return null;
      return matchesIdentity(el, meta, inferRole(el)) ? el : null;
    }
    // A positional CSS path can now identify a different action. Recover only
    // within the original document/shadow root and only for a unique match.
    if (!meta.baseName && !meta.testId && !meta.id && !meta.href && !meta.field) return null;
    let match = null;
    for (const candidate of meta.root.querySelectorAll(CSS.escape(meta.tag))) {
      if (meta.guard && !belongsToRegion(candidate,meta.guard)) continue;
      if (!candidate.isConnected || (meta.owner && formOwner(candidate) !== meta.owner) ||
          !matchesIdentity(candidate, meta, inferRole(candidate)) ||
          accessibleName(candidate) !== meta.baseName || !isVisible(candidate)) continue;
      if (match) return null;
      match = candidate;
    }
    if (match) {
      // A neighboring same-name control may already have its own live ref.
      if (state.refByElement.has(match) && state.refByElement.get(match) !== meta) return null;
      state.refByElement.delete(el);
      state.refByElement.set(match, meta);
      state.refs.set(ref, match);
    }
    return match;
  }

  function parseRefToken(target) {
    if (typeof target !== 'string') return null;
    const t = target.trim();
    const m = t.match(/^(?:ref=)?@(e\d+)$/i) || t.match(/^ref=(e\d+)$/i);
    return m ? '@' + m[1].toLowerCase() : null;
  }

  function roleCandidates(role, scope) {
    return candidates('[role],a[href],button,textarea,select,summary,option,input,[contenteditable],h1,h2,h3,h4,h5,h6,img,' + CSS.escape(role), scope);
  }

  // Cache name matches only. Resolve layout, visibility, modal priority and
  // hit testing on every use. A newly attached shadow root or a navigated
  // iframe can change the root set without a mutation in its parent.
  let textIndex;
  function clearTextIndex() {
    if (!textIndex) return;
    clearTimeout(textIndex.expiry);
    textIndex.observer.disconnect();
    textIndex = null;
  }

  function matchesTokens(hay, needle) {
    if (hay.includes(needle)) return true;
    if (!/\s/.test(needle)) return false;
    const parts = needle.split(/\s+/).filter(Boolean);
    return parts.length > 1 && parts.every(part => hay.includes(part));
  }

  // Coalesce text-only edits until the next read. Keep the original order
  // of hits, and rescan only queries that may have gained new candidates.
  function markTextChanges(records) {
    if (!textIndex || !records.length) return;
    if (records.length > 64) return clearTextIndex();
    for (const record of records) {
      if (record.type === 'attributes') return clearTextIndex();
      if (record.type === 'childList') {
        for (const nodes of [record.addedNodes, record.removedNodes]) {
          for (const node of nodes) if (node.nodeType !== Node.TEXT_NODE) return clearTextIndex();
        }
      }
      let node = record.type === 'characterData' ? record.target.parentElement : record.target;
      while (node?.nodeType === Node.ELEMENT_NODE && node.tagName !== 'HTML') {
        if (textIndex.dirty.has(node)) break;
        // Labels can supply a name outside the changed subtree.
        if (node.tagName === 'LABEL' || (node.id && textIndex.labelIds.has(node.id))) return clearTextIndex();
        textIndex.dirty.add(node);
        if (textIndex.dirty.size > 64) return clearTextIndex();
        node = node.parentElement;
      }
    }
  }

  function refreshTextMatches() {
    if (!textIndex.dirty.size) return;
    const { dirty, entries } = textIndex;
    for (const el of dirty) {
      const name = accessibleName(el).toLowerCase();
      for (const [needle, hits] of entries) {
        const previous = hits.findIndex(hit => hit.el === el);
        const matches = name && matchesTokens(name, needle);
        if (previous === -1) {
          if (matches) entries.delete(needle);
        } else if (matches) {
          hits[previous].name = name;
        } else {
          hits.splice(previous, 1);
        }
      }
    }
    dirty.clear();
  }

  function textMatches(needle, boundary) {
    if (boundary) return scanText(boundary, needle);
    const roots = queryRoots();
    if (textIndex) {
      if (roots.length !== textIndex.roots.length || roots.some((r, i) => r !== textIndex.roots[i])) {
        clearTextIndex();
      } else {
        markTextChanges(textIndex.observer.takeRecords());
      }
    }
    if (!textIndex) {
      const observer = new MutationObserver(markTextChanges);
      const labelIds = new Set();
      for (const root of roots) {
        for (const node of root.querySelectorAll('[aria-labelledby]')) {
          for (const id of node.getAttribute('aria-labelledby').split(/\s+/)) labelIds.add(id);
        }
        observer.observe(root, {
          childList: true, subtree: true, characterData: true, attributes: true,
          // Keep in sync with accessibleName and collectElements. Style and
          // hidden matter because they can prune a whole subtree at scan time.
          attributeFilter: ['id', 'for', 'name', 'type', 'value', 'alt', 'aria-label', 'aria-labelledby',
            'placeholder', 'title', 'data-title', 'data-label', 'data-tooltip', 'data-original-title',
            'hidden', 'style'],
        });
      }
      textIndex = { roots, observer, labelIds, dirty: new Set(), entries: new Map(),
        expiry: setTimeout(clearTextIndex, 2000) };
    } else {
      refreshTextMatches();
    }
    const entries = textIndex.entries;
    if (entries.has(needle)) return entries.get(needle);
    const matches = scanText(document.body, needle);
    if (matches.length <= 256 && needle.length <= 512) {
      if (entries.size >= 8) entries.delete(entries.keys().next().value);
      entries.set(needle, matches);
    }
    return matches;
  }

  function scanText(root, needle) {
    const all = [];
    collectElements(root, all, Infinity);
    const matches = [];
    const readName = nameReader();
    for (const el of all) {
      if (el === root && root !== document.body) continue;
      if (!el.hasAttributes() && !el.firstElementChild && el.tagName !== 'INPUT' &&
          !matchesTokens(cleanText(el.textContent).toLowerCase(), needle)) continue;
      const name = readName(el).toLowerCase();
      if (name && matchesTokens(name, needle)) matches.push({ el, name });
    }
    return matches;
  }

  // A record name is literal, including punctuation and case. Never interpolate
  // page text into a CSS selector or allow a partial ID to select another row.
  const regions = {
    row: 'tr,[role="row"],[data-row-key],[data-row-id]',
    item: 'li,article,[role="listitem"],[role="article"],[role="treeitem"],[data-item-id]',
    dialog: 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]',
    group: 'fieldset,[role="group"],[role="region"],section',
  };
  function parseRegion(value, also) {
    const kind = /^(row|item|dialog|group)=([\s\S]*)$/i.exec(value);
    const custom = !kind && /^css=([\s\S]*?)\s+>>\s+text=([\s\S]*)$/i.exec(value);
    if (!kind && !custom) return null;
    const selector = kind ? regions[kind[1].toLowerCase()] : custom[1].trim();
    const text = cleanText((kind || custom)[2], Infinity);
    const make = text => ({selector, text, tokens:text.split(' '), row:kind?.[1].toLowerCase() === 'row'});
    const spec = make(text);
    if (also != null) spec.also = make(cleanText(also,Infinity));
    return spec;
  }

  // Cache only raw text and traversal paths. Selectors, rendered text,
  // visibility and uniqueness must be evaluated against the live document.
  let regionIndex;
  function clearRegionIndex() {
    if (!regionIndex) return;
    regionIndex.observer.disconnect();
    clearTimeout(regionIndex.timer);
    regionIndex = null;
  }
  function invalidateRegionText(records) {
    if (!regionIndex || !records.length) return;
    if (records.length > 64) return clearRegionIndex();
    for (const record of records) {
      // A detached subtree can be edited outside the observer and reinserted.
      if (record.type === 'childList') {
        for (const node of record.addedNodes) if (node.nodeType === 1) return clearRegionIndex();
      }
      // Invalidate outer records as well as a changed nested record.
      for (let node = record.target; node; node = node.parentElement) regionIndex.rows.delete(node);
    }
  }
  function regionTextCache(count) {
    if (count < 256 || count > 20000) return null;
    if (regionIndex) invalidateRegionText(regionIndex.observer.takeRecords());
    if (!regionIndex) {
      const observer = new MutationObserver(invalidateRegionText);
      observer.observe(document,{childList:true,characterData:true,subtree:true,
        attributes:true,attributeFilter:['role']});
      // Bound retention across different selectors, including nested regions
      // whose textContent can contain many copies of the same descendant.
      regionIndex = {observer,rows:new WeakMap(),remaining:2000000,slots:20000,
        timer:setTimeout(clearRegionIndex,2000)};
    }
    return regionIndex;
  }

  function regionAnchor(region, spec, raw = region.textContent, entry) {
    for (const token of spec.tokens) if (!raw.includes(token)) return null;
    const initial = spec.text[0];
    // A table label must match a whole cell. When all potential text nodes
    // share one cell, re-read its rendered label before walking the subtree.
    if (spec.row && entry?.initial === initial &&
        cleanText(entry.cell.innerText,Infinity) !== spec.text) return null;
    const cells = 'td,th,[role="cell"],[role="gridcell"],[role="rowheader"],[role="columnheader"]';
    const walker = region.ownerDocument.createTreeWalker(region, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    let onlyCell, checkedRegion = false;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.data.includes(initial)) continue;
      const parent = text.parentElement;
      if (!parent) continue;
      const cell = spec.row && parent.closest(cells);
      const inCell = cell && region.contains(cell);
      if (inCell) {
        if (onlyCell === undefined) onlyCell = cell;
        else if (onlyCell !== cell) onlyCell = null;
        if (seen.has(cell)) continue;
        if (cleanText(cell.innerText,Infinity) !== spec.text) {
          seen.add(cell);
          continue;
        }
      } else onlyCell = null;
      if (!checkedRegion) {
        if (!visibleForWait(region)) return null;
        checkedRegion = true;
      }
      if (parent.closest(spec.selector) !== region ||
          parent.closest('script,style,template,noscript,textarea,select,[contenteditable="true"]') ||
          !visibleForWait(parent)) continue;
      // Never match just the prefix of an ID split into inline spans.
      for (let label = inCell ? cell : parent; label && !seen.has(label); label = label.parentElement) {
        seen.add(label);
        if ((inCell || cleanText(label.innerText,Infinity) === spec.text) && !label.querySelector(spec.selector) &&
            (!label.childElementCount || waitText(spec.text,[label],{}))) return label;
        if (inCell || label === region) break;
      }
      // Plain list items often have a direct text label followed by controls.
      if (parent === region && !inCell && cleanText(text.data,Infinity) === spec.text &&
          Array.from(region.children).every(isNativeInteractive)) return region;
    }
    if (entry && onlyCell) {
      entry.initial = initial;
      entry.cell = onlyCell;
    }
    return null;
  }

  // Read short, visible record labels only. Never propose field values, page
  // markup, links' destinations or controls as distinguishing evidence.
  function recordLabels(region, selector) {
    const labels = new Set();
    const walk = region.ownerDocument.createTreeWalker(region,NodeFilter.SHOW_TEXT);
    const ignore = 'script,style,noscript,template,textarea,input,select,button,[contenteditable],' +
      '[role="textbox"],[role="button"],[aria-hidden="true" i],[hidden],[inert]';
    let scanned = 0;
    for (let node = walk.nextNode(); node && scanned++ < 96 && labels.size < 8; node = walk.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !node.data.trim() || parent.closest(selector) !== region ||
          parent.closest(ignore) || !visibleForWait(parent)) continue;
      const cell = parent.closest('th,td,[role="cell"],[role="gridcell"],[role="rowheader"]');
      const label = cell && region.contains(cell) ? cell : parent;
      let value = node.data;
      if (label !== region && label.childElementCount && !label.querySelector(ignore)) {
        // Only join inline pieces when all painted text is visible.
        if (Array.from(label.querySelectorAll('*')).some(el => !visibleForWait(el))) continue;
        value = label.innerText;
      }
      const text = cleanText(value,Infinity);
      if (text && text.length <= 64 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(text)) labels.add(text);
    }
    return [...labels];
  }

  // Build a short list of refinements, never a click plan. A suggestion must
  // identify just one region in the entire document, including offscreen rows.
  // Reuse candidate sets only during this synchronous read.
  function contextReader() {
    const sets = new Map(), known = new WeakMap();
    const selector = Object.values(regions).join(',');
    // Advice is optional. Exhaustion must never be treated as uniqueness.
    let remainingChars = 2000000, remainingTests = 500000, remainingProbes = 1024;
    return (el, fixed) => {
      if (remainingChars < 0 || remainingTests < 0 || remainingProbes < 0) return null;
      let region = fixed?.region;
      if (!region) {
        for (let node = el; node && !region;) {
          region = node.closest(selector);
          const root = node.getRootNode();
          node = root.host || root.defaultView?.frameElement;
        }
      }
      if (!region || region.textContent.length > 8192) return null;
      if (known.has(region)) return known.get(region);
      known.set(region,null);
      const kind = !fixed && Object.keys(regions).find(key => region.matches(regions[key]));
      const css = fixed ? fixed.spec.selector : regions[kind];
      const labels = recordLabels(region,css);
      if (!labels.length) return null;
      if (!sets.has(css)) {
        const peers = fixed?.peers || candidates(css);
        const rows = [];
        if (peers.length > 20000) return null;
        for (const node of peers) {
          const raw = node.textContent;
          remainingChars -= raw.length;
          if (remainingChars < 0) return null;
          rows.push({node,raw});
        }
        sets.set(css,rows);
      }
      // Intersect cheap text filters first. Only inspect geometry until the
      // first actual collision, even if thousands of records share a name.
      function collision(spec, extra) {
        peers: for (const row of sets.get(css)) {
          const {node,raw} = row;
          if (--remainingTests < 0 || remainingProbes < 0) return true;
          if (node === region) continue;
          for (const token of spec.tokens) if (!raw.includes(token)) continue peers;
          if (extra) for (const token of extra.tokens) if (!raw.includes(token)) continue peers;
          // In a flat table each anchor must equal a whole rendered cell.
          // Digits in two unrelated columns otherwise trigger many probes.
          // Fall back to regionAnchor for mixed content or nested cells.
          if (spec.row && node.tagName === 'TR') {
            if (row.cells === undefined) {
              row.cells = node.childNodes.length === node.cells.length && node.cells.length <= 32 &&
                !node.querySelector('td td,td th,th td,th th,[role="cell"],[role="gridcell"],[role="rowheader"],[role="columnheader"]')
                ? Array.from(node.cells, cell => cleanText(cell.innerText,Infinity)) : null;
            }
            if (row.cells && (!row.cells.includes(spec.text) || (extra && !row.cells.includes(extra.text)))) continue;
          }
          if (--remainingProbes < 0 || ((fixed || regionAnchor(node,spec)) &&
              (!extra || regionAnchor(node,extra)))) return true;
        }
        return false;
      }
      const within = fixed?.within;
      const choices = fixed ? [fixed.spec.text] : labels;
      for (const text of choices) {
        const key = within || kind+'='+text;
        const spec = fixed ? fixed.spec : parseRegion(key);
        const anchor = regionAnchor(region,spec);
        if (!anchor) continue;
        let second;
        if (collision(spec)) {
          for (const also of labels) {
            if (also === text) continue;
            const check = parseRegion(key,also).also;
            const candidate = regionAnchor(region,check);
            if (!candidate || collision(spec,check)) continue;
            spec.also = check;
            second = candidate;
            break;
          }
          if (!second) continue;
        }
        const context = {within:key,...(second ? {also:spec.also.text} : {})};
        const result = {context, guard:{region,anchor,second,spec,record:recordIdentity(region)}};
        known.set(region,result);
        return result;
      }
      return null;
    };
  }

  function regionSuggestions(within, spec, matches) {
    if (spec.also || matches.length > 6 || within.length > 256) return [];
    const read = contextReader();
    return matches.map(region => read(region,{region,within,spec:{...spec},peers:matches})?.context).filter(Boolean);
  }

  function controlSuggestions(target, elements) {
    if (!elements?.length) return [];
    const read = contextReader(), suggestions = [];
    for (const el of elements) {
      const choice = read(el);
      if (!choice || suggestions.includes(choice.context)) continue;
      const scope = {strict:true, boundary:choice.guard.region, guard:choice.guard};
      if (resolveTarget(target,scope) === el && !scope.ambiguous) suggestions.push(choice.context);
    }
    return suggestions;
  }

  function regionValid(guard) {
    if (guard.indexed) return state.indexedRefs.get(guard.ref) === guard && indexedRegionValid(guard);
    const {region, spec} = guard;
    return region.isConnected && region.matches(spec.selector) && recordIdentity(region) === guard.record &&
      regionAnchor(region,spec) === guard.anchor &&
      (!spec.also || regionAnchor(region,spec.also) === guard.second);
  }

  // Do not let a nested row's actions satisfy an outer row's command.
  function belongsToRegion(el, guard) {
    for (let node = el; node;) {
      const nearest = node.closest(guard.spec.selector);
      if (nearest) return nearest === guard.region;
      const root = node.getRootNode();
      node = root.host || root.defaultView?.frameElement;
    }
    return false;
  }

  // A boundary may contain open shadow trees or same-origin frames. A ref
  // from elsewhere must never escape it, even if the page has rerendered.
  function insideBoundary(el, boundary) {
    if (!boundary) return true;
    if (Array.isArray(boundary)) return boundary.every(part => insideBoundary(el,part));
    if (boundary.nodeType !== 1) return belongsToRegion(el,boundary) && regionValid(boundary);
    for (let node = el; node;) {
      if (boundary.contains(node)) return true;
      const root = node.getRootNode();
      node = root.host || root.defaultView?.frameElement;
    }
    return false;
  }

  function resolveBoundary(within, strict = true, also) {
    if (also != null && (typeof also !== 'string' || !also.trim() ||
        typeof within !== 'string' || !parseRegion(within.trim()))) {
      return {ok:false,error:'also 需要配合可见文字区域使用，请提供第二个完整标签'};
    }
    const scope = { strict: strict !== false };
    if (within != null) {
      if (typeof within !== 'string' || !within.trim()) {
        return { ok: false, error: 'within 需要明确的区域' };
      }
      const ref = parseRefToken(within);
      if (ref) {
        scope.boundary = resolveRef(ref);
        scope.guard = state.indexedRefs.get(ref);
        if (scope.guard && !scope.boundary) return changedTarget();
      } else {
        const spec = parseRegion(within.trim(),also);
        if (spec && (!spec.text || !spec.selector)) return {ok:false,error:'请提供完整的区域类型和可见文字'};
        let matches;
        try {
          matches = candidates(spec ? spec.selector : within.trim().replace(/^css=/i, ''));
          if (spec) {
            const hits = [];
            const cache = regionTextCache(matches.length);
            regionLoop: for (const region of matches) {
              // Open shadow roots and frame documents are independent trees.
              const indexed = cache && region.getRootNode() === document;
              let entry = indexed && cache.rows.get(region);
              const raw = entry ? entry.raw : region.textContent;
              if (!entry && indexed && cache.slots && raw.length <= 4096 && raw.length <= cache.remaining) {
                entry = {raw};
                cache.rows.set(region,entry);
                cache.remaining -= raw.length;
                cache.slots--;
              }
              if (spec.also) for (const token of spec.also.tokens) if (!raw.includes(token)) continue regionLoop;
              const anchor = regionAnchor(region,spec,raw,entry);
              if (!anchor) continue;
              const second = spec.also && regionAnchor(region,spec.also,raw,entry);
              if (spec.also && !second) continue;
              hits.push(region);
              if (hits.length > (also == null ? 6 : 1)) break;
              if (hits.length === 1) scope.guard = {region, anchor, second, spec, record:recordIdentity(region)};
            }
            matches = hits;
          }
        }
        catch (_) { return { ok: false, error: '无效的区域选择器: ' + within }; }
        if (matches.length > 1) {
          const suggestions = spec ? regionSuggestions(within.trim(),spec,matches) : [];
          return {ok:false,ambiguous:true,...(suggestions.length ? {suggestions} : {}),
            error:'匹配多个区域，请指定唯一的选择器或 @eN: ' + within};
        }
        scope.boundary = matches[0];
      }
      if (!scope.boundary) return { ok: false, notFound: true, error: '未找到操作区域: ' + within };
    }
    return scope;
  }

  function actionTarget(opts, attemptArgs = opts) {
    const { target, within, strict, also } = opts;
    const semantic = /^(?:role|text|aria|label|placeholder)[=:]/i.test(String(target || '').trim());
    const refKey = parseRefToken(target);
    const refGuard = state.indexedRefs.get(refKey) || state.refMeta.get(refKey)?.guard;
    if (refGuard?.indexed && !regionValid(refGuard)) return changedTarget();
    const observed = attempts.get(attemptArgs)?.pins?.observed;
    if (!observed && within == null && also == null && !(strict ?? semantic)) return { el: resolveTarget(target), boundary:refGuard };
    if (within != null && !target) return {ok:false, error:'限定区域时请指定目标元素'};
    const attempt = attempts.get(attemptArgs);
    const scope = resolveBoundary(within, strict ?? (within != null || semantic), also);
    if (scope.ok === false) return attempt?.pins?.region ? changedTarget() : scope;
    if (scope.guard || attempt?.pins?.region) {
      if (!acceptRetryTarget(attemptArgs,scope.boundary,'region')) return changedTarget();
      if (attempt) attempt.guard = scope.guard;
    }
    const el = resolveTarget(target, scope);
    if (observed && (observed.node.deref() !== el || scope.ambiguous)) return changedTarget();
    if (scope.ambiguous) {
      const suggestions = within == null ? controlSuggestions(target,scope.tied) : [];
      return {ok:false,ambiguous:true,...(suggestions.length ? {suggestions} : {}),
        error:'多个控件同等匹配，请用 --within 限定区域或指定 @eN: ' + target};
    }
    if (el && (scope.guard ? !belongsToRegion(el,scope.guard) : !insideBoundary(el,scope.boundary))) {
      return { ok: false, error: '目标位于指定操作区域外: ' + target };
    }
    const boundary = scope.guard || scope.boundary;
    return { el, boundary: boundary && refGuard ? [boundary,refGuard] : boundary || refGuard };
  }

  function resolveTarget(target, scope) {
    if (!target || typeof target !== 'string') return null;
    const trimmed = target.trim();
    const refKey = parseRefToken(trimmed);
    if (refKey) return resolveRef(refKey);
    let best = null;
    let bestScore = Infinity;
    const readName = nameReader();
    function consider(el, score) {
      if (scope?.guard && !belongsToRegion(el,scope.guard)) return;
      if (scope?.waitVisible && !visibleForWait(el)) return;
      if (score < bestScore) {
        best = el;
        bestScore = score;
        if (scope?.strict) { scope.ambiguous = false; scope.tied = null; }
      } else if (scope?.strict && score === bestScore && best !== el) {
        scope.ambiguous = true;
        scope.tied ||= [best];
        if (scope.tied.length < 6) scope.tied.push(el);
      }
    }
    // 模态弹窗/视口加权：优先命中顶层弹窗与当前视口内元素，避免误点底层背景同名按钮
    function priorityBonus(el) {
      let bonus = 0;
      const r = getViewportRect(el);
      if (r.bottom >= 0 && r.top <= window.innerHeight && r.right >= 0 && r.left <= window.innerWidth) {
        bonus -= 3;
      }
      if (el.closest && el.closest('[role="dialog"], [aria-modal="true"], .ant-modal, .weui-desktop-dialog, .el-dialog, dialog[open]')) {
        bonus -= 6;
      }
      return bonus;
    }
    if (/^placeholder[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^placeholder[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = candidates('[placeholder],[data-placeholder]', scope);
      for (const el of all) {
        const ph = (el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '').trim().toLowerCase();
        if (!ph || !matchesTokens(ph, needle)) continue;
        if (!isVisible(el)) continue;
        const score = (ph === needle ? 0 : 10) + priorityBonus(el) + ph.length / 1000;
        consider(el, score);
      }
      return best;
    }
    if (/^label[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^label[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = candidates('input,textarea,select,[contenteditable]', scope);
      for (const el of all) {
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT' && !el.isContentEditable) continue;
        if (!isVisible(el)) continue;
        const name = readName(el).toLowerCase();
        if (!name || !matchesTokens(name, needle)) continue;
        const score = (name === needle ? 0 : 10) + priorityBonus(el) + name.length / 1000;
        consider(el, score);
      }
      return best;
    }
    if (/^aria[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^aria[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const all = candidates('[aria-label],[title],[data-tooltip],[data-title]', scope);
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
        consider(el, score);
      }
      return best;
    }
    if (/^role[=:]/i.test(trimmed)) {
      const spec = trimmed.replace(/^role[=:]/i, '').trim();
      const colonIdx = spec.indexOf(':');
      const wantRole = (colonIdx >= 0 ? spec.slice(0, colonIdx) : spec).trim().toLowerCase();
      const wantName = (colonIdx >= 0 ? spec.slice(colonIdx + 1) : '').trim().toLowerCase();
      if (!wantRole) return null;
      const all = roleCandidates(wantRole, scope);
      for (const el of all) {
        if (inferRole(el) !== wantRole) continue;
        const name = readName(el).toLowerCase();
        if (wantName && !matchesTokens(name, wantName)) continue;
        if (!isVisible(el)) continue;
        const score = (wantName && name === wantName ? 0 : 10) + priorityBonus(el) + name.length / 1000;
        consider(el, score);
      }
      return best;
    }
    if (/^text[=:]/i.test(trimmed)) {
      const needle = trimmed.replace(/^text[=:]/i, '').trim().toLowerCase();
      if (!needle) return null;
      const matches = textMatches(needle, scope?.boundary);
      // A hovered menu wrapper may inherit a pointer cursor and contain
      // the concatenation of every label. Rank its actual entries instead.
      let wrappers;
      for (const {el} of matches) {
        if (el.tagName !== 'LI' || !isVisible(el)) continue;
        wrappers ||= new Set();
        for (let node=el.parentElement; node && !wrappers.has(node); node=node.parentElement) {
          if (isNativeInteractive(node)) break;
          wrappers.add(node);
        }
      }
      for (const { el, name } of matches) {
        if (wrappers?.has(el) || !isVisible(el)) continue;
        const score = (name === needle ? 0 : 10) + (isInteractive(el) ? 0 : 5) + priorityBonus(el) + name.length / 1000;
        consider(el, score);
      }
      return best;
    }
    const css = trimmed.replace(/^css=/i, '');
    if (!scope?.boundary && !scope?.strict) return deepQuerySelector(css);
    try {
      let found = candidates(css, scope);
      if (scope.guard) found = Array.from(found).filter(el => belongsToRegion(el,scope.guard));
      if (scope.strict && found.length > 1) {
        scope.ambiguous = true;
        scope.tied = Array.prototype.slice.call(found,0,6);
      }
      return found[0] || null;
    } catch (_) {
      if (scope) scope.invalidSelector = true;
      return null;
    }
  }

  // --- Antigravity-grade Visual FX (Shadow DOM isolated: smooth SVG AI cursor + indigo aura/ripple + floating dark action pill + target outline) ---
  function ensureFxRoot() {
    let host = document.getElementById('__wise-auto-fx-root');
    if (host && host.shadowRoot) {
      if (host.dataset.wiseFxV === '4') return host.shadowRoot;
      host.remove();
    }
    host = document.createElement('div');
    host.id = '__wise-auto-fx-root';
    host.dataset.wiseFxV = '4';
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
          left: 0;
          top: 0;
          transition: transform 130ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
          opacity: 0;
          pointer-events: none;
        }
        .halo.show { opacity: 1; }
        .cursor-wrap {
          position: fixed;
          left: 0;
          top: 0;
          transform: translate3d(-120px, -120px, 0);
          transition: transform 130ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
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
        @media (prefers-reduced-motion: reduce) {
          .frame, .halo, .cursor-wrap, .pill { transition: none; }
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
      // Keep the hit geometry from dispatch, but paint only the last pointer
      // update in a frame. Never retain detached DOM nodes for a later paint.
      if (document.hidden) return;
      state.nextPaint = { rect: el && getViewportRect(el), x, y, withRipple, label };
      if (state.paintFrame !== undefined) return;
      state.paintFrame = requestAnimationFrame(() => {
        state.paintFrame = undefined;
        const paint = state.nextPaint;
        state.nextPaint = null;
        if (paint) fx.paint(paint);
      });
    },
    paint({ rect: r, x, y, withRipple, label }) {
      try {
        const shadow = ensureFxRoot();
        const frame = shadow.querySelector('.frame');
        const halo = shadow.querySelector('.halo');
        const ripple = shadow.querySelector('.ripple');
        const cursorWrap = shadow.querySelector('.cursor-wrap');
        const pill = shadow.querySelector('.pill');
        if (frame) frame.classList.add('show');
        if (r) {
          const pad = 3;
          const left = Math.max(0, r.left - pad);
          const top = Math.max(0, r.top - pad);
          const right = Math.min(window.innerWidth, r.right + pad);
          const bottom = Math.min(window.innerHeight, r.bottom + pad);
          halo.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0)';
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
          if (cursorWrap) {
            // Frame-paced drag already provides easing. A second transition
            // would make the cursor trail behind the drop target.
            cursorWrap.style.transitionProperty = state.dragging ? 'opacity' : '';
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
          if (withRipple && ripple && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
            ripple.style.left = cx + 'px';
            ripple.style.top = cy + 'px';
            state.ripple?.cancel();
            state.ripple = ripple.animate([
              { transform: 'scale(.35)', opacity: .95 },
              { transform: 'scale(2.1)', opacity: 0 },
            ], { duration: 340, easing: 'cubic-bezier(.16,1,.3,1)' });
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
        if (state.paintFrame !== undefined) cancelAnimationFrame(state.paintFrame);
        state.paintFrame = undefined;
        state.nextPaint = null;
        state.ripple?.cancel();
        stopScroll();
        state.scrollCarry = null;
        state.dragging?.cancel();
        state.condition = null;
        state.activation = null;
        state.wake?.();
        clearTextIndex();
        clearRegionIndex();
        clearReadTree();
        clearHover();
        clearOptionCache();
        clearPendingInput();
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
    if (el.getAttribute('href')?.startsWith('#') ||
        el.closest('nav,header,footer,[role="navigation"],[role="menu"]')) return baseName;
    // 电商/信息流卡片中图片链接常不含价格/标题，向上查找紧凑卡片容器补齐文本（零截图选品关键）
    let p = el.parentElement;
    let depth = 0;
    while (p && p !== el.ownerDocument.body && depth < 3) {
      if (p.matches('ul,ol,table,tbody,form,main,article[role="main"]')) break;
      const r = p.getBoundingClientRect();
      if (r.width >= 120 && r.width <= 620 && r.height >= 60 && r.height <= 520) {
        // Do not give multiple unrelated links the name of their common panel.
        if (p.querySelector('input,select,textarea,button') ||
            Array.from(p.querySelectorAll('a[href]')).some(a => a.href !== el.href)) break;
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

  function scopedExcerpt(root, guard, maxChars) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    let size = 0;
    for (let node = walker.nextNode(); node && size < maxChars; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!el || !node.data.trim() || el.closest('script,style,textarea,select,[contenteditable="true"]') ||
          (guard && !belongsToRegion(el,guard)) || !visibleForWait(el)) continue;
      // Inline fragments of an ID must remain contiguous.
      if (parts.length && ownerWin(el).getComputedStyle(el).display !== 'inline') parts.push(' ');
      parts.push(node.data);
      size += node.data.length;
    }
    return cleanText(parts.join(''),maxChars);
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

  // Compare only like-for-like snapshots. Count repeated non-interactive
  // lines separately, and resynchronize order after a sort or a drag.
  function snapshotDelta(previous, lines) {
    if (previous.length === lines.length && lines.every((line, i) => line === previous[i])) {
      return { text:'(无变化)', stats:{ added:0, removed:0, unchanged:lines.length } };
    }
    function subtract(input, other, sign, out) {
      const counts = new Map();
      for (const line of other) counts.set(line, (counts.get(line) || 0) + 1);
      const kept = [];
      for (const line of input) {
        const count = counts.get(line);
        if (!count) out.push(sign + line);
        else {
          counts.set(line, count - 1);
          kept.push(line);
        }
      }
      return kept;
    }
    const delta = [];
    const before = subtract(previous, lines, '- ', delta);
    const after = subtract(lines, previous, '+ ', delta);
    const reordered = before.some((line, i) => line !== after[i]);
    const stats = { added:lines.length - after.length, removed:previous.length - before.length,
      unchanged:after.length };
    if (reordered) stats.reordered = true;
    return { text:reordered ? lines.join('\n') : delta.join('\n'), stats };
  }

  function snapshot(opts = {}) {
    const interactiveOnly = opts.interactive !== false;
    const viewportOnly = opts.viewport === true || opts.viewportOnly === true;
    const withSummary = opts.summary === true;
    const filter = (opts.filter || '').trim().toLowerCase();
    const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : 300;
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 32000;
    if (opts.within != null && opts.selector) return {ok:false,error:'请仅使用 within 或 selector 之一'};
    const scope = resolveBoundary(opts.within, true, opts.also);
    if (scope.ok === false) return scope;
    const root = scope.boundary || (opts.selector ? deepQuerySelector(opts.selector) : document.body);
    if (!root) {
      return { ok: false, error: '找不到指定作用域元素: ' + opts.selector };
    }

    // A long page can have thousands of nodes above the current viewport.
    // A scoped search must also see matches beyond the default scan budget.
    const scanLimit = viewportOnly || filter ? Infinity : 5000;
    const all = readElements(root, scanLimit + 1);
    const scanTruncated = all.length > scanLimit;
    const styleCache = new WeakMap();
    const visiblePart = viewportOnly ? viewportReader(styleCache) : null;

    state.refs.clear();
    state.refMeta.clear();

    const lines = [];
    const readName = nameReader();
    const emittedInteractive = new WeakSet();
    let refSeq = 0;
    let totalChars = 0;
    let truncated = scanTruncated;
    let fileInputs = 0;
    const richTextEditors = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (let i = 0; i < all.length && i < scanLimit; i++) {
      const el = all[i];
      if (scope.guard && !belongsToRegion(el,scope.guard)) continue;
      if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file') {
        fileInputs++;
      }
      if (lines.length >= maxNodes) { truncated = true; continue; }

      // 先取 rect：零尺寸或视口外直接跳过，避免无意义的 getComputedStyle 调用
      const rawRect = el.getBoundingClientRect();
      if (rawRect.width <= 0.5 || rawRect.height <= 0.5) continue;
      const inMainWin = ownerWin(el) === window;
      if (viewportOnly && inMainWin && (rawRect.bottom < 0 || rawRect.top > vh || rawRect.right < 0 || rawRect.left > vw)) {
        continue;
      }

      let style = styleCache.get(el);
      if (!style) {
        style = ownerWin(el).getComputedStyle(el);
        styleCache.set(el, style);
      }
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }

      const interactive = isInteractive(el, style, rawRect, emittedInteractive, styleCache);
      if (interactiveOnly && !interactive) continue;

      const rect = inMainWin ? rawRect : getViewportRect(el, rawRect);
      if (viewportOnly && !visiblePart(el, rect, style)) continue;

      const role = inferRole(el);
      const baseName = readName(el);
      const name = interactive ? enrichCardName(el, baseName) : baseName;
      const val = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')
        ? fieldPreview(el)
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
        ref = rememberRef(el, role, name, baseName, scope.guard);
      }

      const flags = [];
      if (el.matches(':disabled') || el.closest('[aria-disabled="true" i],[inert]')) flags.push('disabled');
      if (el.readOnly || el.getAttribute('aria-readonly') === 'true') flags.push('readonly');
      if (el.checked || el.getAttribute('aria-checked') === 'true') flags.push('checked');
      if (el.getAttribute('aria-selected') === 'true') flags.push('selected');
      if (el.getAttribute('aria-expanded') === 'true') flags.push('expanded');
      if (el.required) flags.push('required');
      if (ownerWin(el) !== window) flags.push('in-iframe');
      if (el.getRootNode().activeElement === el) flags.push('focused');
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
        if (ref) {
          state.refs.delete(ref);
          state.refMeta.delete(ref);
          if (richTextEditors.at(-1)?.ref === ref) richTextEditors.pop();
          refSeq--;
        }
        truncated = true;
        break;
      }
      lines.push(line);
      totalChars += line.length + 1;
    }

    if (state.lastSnapshotUrl !== location.href) {
      state.snapshots.clear();
      state.lastSnapshotUrl = location.href;
    }
    const key = JSON.stringify([opts.selector || '', opts.within || '', opts.also || '', interactiveOnly, viewportOnly,
      filter, maxNodes, maxChars, opts.includeHrefs === true]);
    const previous = state.snapshots.get(key);
    const delta = opts.diff && previous ? snapshotDelta(previous, lines) : null;
    state.snapshots.delete(key);
    if (totalChars <= 128000) {
      if (state.snapshots.size >= 4) state.snapshots.delete(state.snapshots.keys().next().value);
      state.snapshots.set(key, lines);
    }

    const docEl = document.documentElement;
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      count: lines.length,
      refCount: refSeq,
      fileInputs,
      viewportOnly,
      truncated,
      diff: delta?.stats || null,
      scroll: {
        y: Math.round(window.scrollY),
        height: docEl ? docEl.scrollHeight : 0,
        clientHeight: vh,
      },
      ...(richTextEditors.length ? { richTextEditors } : {}),
      ...(withSummary ? { excerpt: scope.boundary ? scopedExcerpt(root,scope.guard,opts.excerptChars || 750) :
        buildPageExcerpt(opts.excerptChars || 750) } : {}),
      tree: delta ? delta.text : lines.join('\n'),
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
    const visiblePart = viewportReader();
    for (const [ref, el] of state.refs.entries()) {
      if (!el?.isConnected || resolveRef(ref) !== el) continue;
      const rawRect = el.getBoundingClientRect();
      const computed = ownerWin(el).getComputedStyle(el);
      if (!isVisible(el, computed, rawRect)) continue;
      const r = visiblePart(el, getViewportRect(el, rawRect), computed);
      if (!r) continue;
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
    if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
  }

  function unavailable(el, target, edit = false) {
    // closest() stops at a shadow boundary. Check each host and embedding
    // frame too, including a detached document whose own nodes are connected.
    for (let node = el; node;) {
      const needsBox = node === el || node.tagName === 'IFRAME';
      if (!node.isConnected || node.closest('[inert]') || (needsBox && (!isVisible(node) ||
          (node.checkVisibility && !node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))))) {
        return { ok: false, notFound: true, error: '目标元素不可见或不可交互: ' + target };
      }
      if (node.matches(':disabled') || node.closest('[aria-disabled="true" i]')) {
        return { ok: false, notFound: true, disabled: true, error: '目标元素当前不可用(disabled): ' + target };
      }
      const root = node.getRootNode();
      if (root === document) break;
      node = root.host || root.defaultView?.frameElement;
      if (!node) return { ok: false, notFound: true, error: '目标所在页面已离开: ' + target };
    }
    if (edit && (el.readOnly || el.getAttribute('aria-readonly') === 'true')) {
      return { ok: false, notFound: true, readOnly: true, error: '目标元素当前只读: ' + target };
    }
    return null;
  }

  // Resolve from the outside in, so an overlay on a frame or shadow host
  // cannot be bypassed by a successful hit test inside its document.
  function hitAt(x, y, stopAt) {
    let el = document.elementFromPoint(x, y);
    for (let depth = 0; el && el !== stopAt && depth < 32; depth++) {
      if (el.shadowRoot && el.shadowRoot.elementFromPoint) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      } else if (el.tagName === 'IFRAME' && el.contentDocument) {
        const g = frameGeometry(el);
        const lx = (x - g.x) / g.sx;
        const ly = (y - g.y) / g.sy;
        const inner = el.contentDocument.elementFromPoint(lx, ly);
        if (!inner) break;
        x = lx;
        y = ly;
        el = inner;
      } else break;
    }
    return { el, localX: x, localY: y, crossOrigin: el?.tagName === 'IFRAME' && !el.contentDocument };
  }

  function movingBoxAnimation(el) {
    // Let static elements through in the first IPC. Retry geometry animations
    // on the target or its ancestors, ignoring color/opacity-only effects.
    for (let node = el; node; node = node.parentElement || node.getRootNode().host || ownerWin(node).frameElement) {
      if (!node.getAnimations) continue;
      for (const animation of node.getAnimations()) {
        if (animation.playState !== 'running' || !animation.effect?.getKeyframes) continue;
        const frames = animation.effect.getKeyframes();
        // Repeated transforms are common in pulsing buttons. A property with
        // an implicit endpoint can still interpolate from its underlying value.
        const properties = new Set();
        for (const frame of frames) {
          for (const key of Object.keys(frame)) {
            if (/^(transform|translate|scale|rotate|left|right|top|bottom|width|height|margin|padding|inset|offsetPath|offsetDistance)/.test(key)) properties.add(key);
          }
        }
        for (const key of properties) {
          if (frames[0].computedOffset !== 0 || frames.at(-1).computedOffset !== 1 ||
              animation.effect.iterationComposite === 'accumulate' ||
              frames.some(f => f[key] !== frames[0][key] || f.composite === 'accumulate')) return animation;
        }
      }
    }
    return false;
  }

  // An inner icon is part of its button. An independent action on a card
  // (for example its delete button) must never stand in for the card itself.
  function ownsPoint(el, hit) {
    if (hit === el) return true;
    if (!hit || !el.contains(hit)) return false;
    for (let node = hit; node && node !== el; node = node.parentElement) {
      if (node === el.control) return true;
      if (node.matches('button,a[href],input,select,textarea,summary,[contenteditable="true"]') ||
          INTERACTIVE_ROLES.has(node.getAttribute('role'))) return false;
    }
    return true;
  }

  // Fixed sample grids miss the exposed edge of a control behind a sticky
  // panel. Subtract the actual occluder, then probe the largest remaining
  // rectangle first. Bound both the queue and hit tests on complex layouts.
  function exposedPoint(el, box, firstHit) {
    const queue = [];
    function add(left, top, right, bottom) {
      if (right - left >= 1 && bottom - top >= 1) {
        queue.push({ left, top, right, bottom, area: (right - left) * (bottom - top) });
      }
    }
    function subtract({ left, top, right, bottom }, blocker) {
      if (!blocker) return;
      const b = getViewportRect(blocker);
      add(left, top, right, Math.min(bottom, b.top));
      add(left, Math.max(top, b.bottom), right, bottom);
      const t = Math.max(top, b.top), end = Math.min(bottom, b.bottom);
      add(left, t, Math.min(right, b.left), end);
      add(Math.max(left, b.right), t, right, end);
    }
    subtract(box, firstHit);
    // A wrapped inline link can have empty space in its bounding rectangle.
    const fragments = el.getClientRects();
    for (let i = 0; fragments.length > 1 && i < Math.min(fragments.length, 12); i++) {
      const r = getViewportRect(el, fragments[i]);
      add(Math.max(r.left, box.left), Math.max(r.top, box.top),
          Math.min(r.right, box.right), Math.min(r.bottom, box.bottom));
    }
    for (let i = 0; queue.length && i < 12; i++) {
      queue.sort((a, b) => a.area - b.area);
      const part = queue.pop();
      const x = (part.left + part.right) / 2, y = (part.top + part.bottom) / 2;
      const hit = hitAt(x, y, el);
      if (ownsPoint(el, hit.el)) {
        return { ok: true, x, y, localX: hit.localX, localY: hit.localY };
      }
      subtract(part, hit.el);
    }
    return null;
  }

  function pinnedPanel(el, hit) {
    for (let node = hit; node; node = node.parentElement || node.getRootNode().host || ownerWin(node).frameElement) {
      if (node === el) break;
      const position = ownerWin(node).getComputedStyle(node).position;
      if (position === 'fixed' || position === 'sticky' || node.matches('dialog,[aria-modal="true"]')) {
        return insideBoundary(el,node) || insideBoundary(node,el) ? null : node;
      }
    }
    return null;
  }

  // Centering is insufficient when a dock or pinned column occupies the
  // middle of a scrollport. Pick a reachable strip beside the panel, in
  // viewport coordinates, then translate back to the scroller's CSS pixels.
  function panelAdjustment(el, rect, blocker) {
    const panel = pinnedPanel(el,blocker);
    if (!panel) return null;
    if (panel.matches('dialog,[aria-modal="true"]')) return {blocked:true};
    const b = getViewportRect(panel);
    // Keep the underlying page still while a full-screen mask is up.
    if (b.left <= 0 && b.top <= 0 && b.right >= innerWidth && b.bottom >= innerHeight) return {blocked:true};
    const clip = viewportReader();
    for (const box of scrollBoxes(el)) {
      const win = ownerWin(box), style = win.getComputedStyle(box);
      const root = box === box.ownerDocument.scrollingElement;
      const r = root ? getViewportRect(box, {left:0,top:0,width:win.innerWidth,height:win.innerHeight,
        right:win.innerWidth,bottom:win.innerHeight}) : getViewportRect(box);
      const sx = r.width / (root ? win.innerWidth : box.offsetWidth);
      const sy = r.height / (root ? win.innerHeight : box.offsetHeight);
      if (!(sx > 0 && sy > 0)) continue;
      const left = r.left + box.clientLeft * sx, top = r.top + box.clientTop * sy;
      const port = clip(box, {left,top,right:left+box.clientWidth*sx,bottom:top+box.clientHeight*sy},style);
      if (!port) continue;
      let best, obstructed = false;
      function consider(axis, start, end, scale, near, far, depth = 0) {
        const vertical = axis === 'top';
        const room = end - start;
        if (room < 2) return;
        const offset = vertical ? box.scrollTop : box.scrollLeft;
        const extent = vertical ? box.scrollHeight-box.clientHeight : box.scrollWidth-box.clientWidth;
        const overflow = vertical ? style.overflowY : style.overflowX;
        if (extent <= 0 || !(root ? !/^(hidden|clip)$/.test(overflow) : /^(auto|scroll|overlay)$/.test(overflow))) return;
        const inset = Math.min(room/2, (far-near)/2 + 3);
        const center = (near+far)/2;
        const aim = Math.max(start+inset, Math.min(end-inset,center));
        // RTL and reversed flex scrollers can expose a negative range.
        // At the origin preserve the requested sign and let WebKit clamp.
        const requested = offset + (center-aim)/scale;
        const goal = Math.max(offset > 0 ? 0 : -extent, Math.min(offset < 0 ? 0 : extent,requested));
        const shift = (offset-goal)*scale;
        const visible = Math.min(end,far+shift) - Math.max(start,near+shift);
        if (Math.abs(shift) < .5 || visible < 2) return;
        // A second pinned bar may cover the proposed landing. Subtract it
        // before scrolling, so repeated checks cannot bounce between docks.
        const lo = vertical ? Math.max(port.left,rect.left) : Math.max(port.top,rect.top);
        const hi = vertical ? Math.min(port.right,rect.right) : Math.min(port.bottom,rect.bottom);
        const cross = (lo+hi)/2;
        const along = (Math.min(end,far+shift)+Math.max(start,near+shift))/2;
        const hit = vertical ? hitAt(cross,along) : hitAt(along,cross);
        const other = pinnedPanel(el,hit.el);
        if (other && other !== panel) {
          const cover = getViewportRect(other);
          const spans = vertical ? cover.left <= lo && cover.right >= hi : cover.top <= lo && cover.bottom >= hi;
          if (spans) {
            obstructed = true;
            if (depth < 2) {
              const a = vertical ? cover.top : cover.left, b = vertical ? cover.bottom : cover.right;
              if (a < end) consider(axis,start,a,scale,near,far,depth+1);
              if (b > start) consider(axis,b,end,scale,near,far,depth+1);
            }
            return;
          }
        }
        if (!best || visible > best.visible || (visible === best.visible && Math.abs(shift) < best.distance)) {
          best = {box,axis,goal,visible,distance:Math.abs(shift)};
        }
      }
      consider('top',port.top,Math.min(port.bottom,b.top),sy,rect.top,rect.bottom);
      consider('top',Math.max(port.top,b.bottom),port.bottom,sy,rect.top,rect.bottom);
      consider('left',port.left,Math.min(port.right,b.left),sx,rect.left,rect.right);
      consider('left',Math.max(port.left,b.right),port.right,sx,rect.left,rect.right);
      if (best) return best;
      if (obstructed || insideBoundary(panel,box)) return {blocked:true};
    }
    return null;
  }

  function pointerPoint(el, opts, probeOnly = false, boundary) {
    const error = !opts.force && unavailable(el, opts.target);
    if (error) return error;
    if (!opts.force && movingBoxAnimation(el)) {
      return { ok: false, notFound: true, moving: true, error: '目标元素仍在移动: ' + opts.target };
    }
    if (!probeOnly && opts.force) ensureInView(el);
    let blocker;
    for (let attempt = 0; attempt < 2; attempt++) {
      const local = el.getBoundingClientRect();
      const r = getViewportRect(el, local);
      if (opts.force && !opts.dryRun && el.tagName !== 'IFRAME') {
        return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2,
          localX: local.left + local.width / 2, localY: local.top + local.height / 2 };
      }
      // Test the center first, without moving a viewport that already has
      // a usable target. Resolve scrollport clipping only after a miss.
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const centered = cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight;
      if (centered) {
        const hit = hitAt(cx, cy, el);
        if (ownsPoint(el, hit.el)) return {ok:true, x:cx, y:cy, localX:hit.localX, localY:hit.localY};
        blocker = hit.el;
      }
      const part = viewportReader()(el, r, ownerWin(el).getComputedStyle(el));
      if (part) {
        const {left, top, width, height} = part;
        let centerBlocker = blocker;
        for (const [u, v] of [[.5,.5],[.12,.5],[.88,.5],[.5,.12],[.5,.88],[.12,.12],[.88,.12],[.12,.88],[.88,.88]]) {
          const x = left + width * u, y = top + height * v;
          if (centered && x === cx && y === cy) continue;
          const hit = hitAt(x, y, el);
          if (ownsPoint(el, hit.el)) return {ok:true, x, y, localX:hit.localX, localY:hit.localY};
          if (u === .5 && v === .5) centerBlocker = hit.el;
        }
        blocker = centerBlocker;
        const point = exposedPoint(el, part, blocker);
        if (point) return point;
      }
      if (probeOnly) break;
      const adjust = part && blocker && panelAdjustment(el,r,blocker);
      if (adjust?.blocked) break;
      if (!adjust && attempt !== 0) break;
      const identity = actionIdentity(el,inferRole(el));
      const scope = actionScope();
      if (adjust) {
        const {box,axis,goal} = adjust;
        scrollToGrid(box,axis,scrollGridOffset(box,goal),'instant');
      } else {
        // A nested overflow container can hide an otherwise on-screen rect.
        el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
      }
      if (scope !== actionScope()) return changedPage();
      if (!el.isConnected || !matchesIdentity(el,identity,inferRole(el)) || !insideBoundary(el,boundary)) {
        return {ok:false,stopBatch:true,error:'滚动定位时目标已被替换'};
      }
      // The plan is only a prediction. Recheck the actual hit stack without
      // allowing another adjustment or synthesizing an event on the panel.
      if (adjust) return pointerPoint(el,opts,true,boundary);
      const moved = getViewportRect(el);
      if (moved.left === r.left && moved.top === r.top) break;
    }
    const obscuredBy = blocker ? buildCssPath(blocker) : '视口外';
    return { ok: false, notFound: true, obscuredBy, error: '目标元素被遮挡: ' + opts.target + ' (' + obscuredBy + ')' };
  }

  // A hidden WKWebView can suspend animation frames even while its DOM
  // is changing. Keep layout probes cancellable in either scheduling mode.
  function afterLayout(check) {
    if (document.hidden) {
      const timer = setTimeout(check,24);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }

  // A trigger can change before its controlled menu or tab panel mounts.
  // Capture the link before dispatch, including for a native mouse click.
  function trackActivation(el) {
    const key = el.getAttribute('role') === 'tab' ? 'aria-selected' :
      el.hasAttribute('aria-expanded') || el.hasAttribute('aria-controls') ? 'aria-expanded' :
      el.hasAttribute('aria-pressed') ? 'aria-pressed' : null;
    if (!key) return null;
    const id = state.activationSeq = (state.activationSeq || 0) + 1;
    const before = el.getAttribute(key);
    const links = el.getAttribute('aria-controls') || '';
    state.activation = {id,ref:new WeakRef(el),key,before,links,origin:actionScope(),record:recordIdentity(el)};
    return id;
  }

  function waitForActivation(id, probeMs, panelMs) {
    const job = state.activation;
    if (!job || job.id !== id) return 'stale';
    state.activation = null;
    const el = job.ref.deref();
    if (!el) return 'stale';
    state.wake?.();
    return new Promise(resolve => {
      let cancelSample, timer, pending = false;
      const observed = new WeakSet();
      const observer = new MutationObserver(check);
      const wake = () => finish('interrupted');
      function finish(reason) {
        if (state.wake !== wake) return;
        state.wake = null;
        observer.disconnect();
        clearTimeout(timer);
        cancelSample?.();
        resolve(reason);
      }
      function check() {
        if (state.wake !== wake) return;
        if (job.origin !== actionScope() || !el.isConnected) return finish('stale');
        if (recordIdentity(el) !== job.record) return finish('recycled');
        const value = el.getAttribute(job.key);
        if (value === job.before || (value !== 'true' && value !== 'false')) return;
        const links = (el.getAttribute('aria-controls') || job.links).trim();
        if (job.links && links !== job.links.trim()) return finish('stale');
        const linked = job.key !== 'aria-pressed' && links;
        if (linked && !pending) {
          pending = true;
          clearTimeout(timer);
          timer = setTimeout(() => finish('pending'),panelMs);
        }
        if (el.matches(':disabled') || el.closest('[aria-busy="true"],[aria-disabled="true"],[data-loading],[data-pending]')) return;
        if (linked) {
          const root = el.getRootNode();
          for (const key of links.split(/\s+/)) {
            const panel = root.getElementById(key);
            if (panel && !observed.has(panel)) {
              observed.add(panel);
              observer.observe(panel,{childList:true,subtree:true,attributes:true,
                attributeFilter:['hidden','style','class','aria-hidden','aria-busy','aria-valuenow']});
              if (panel.parentNode) observer.observe(panel.parentNode,{childList:true});
            }
            const shown = panel && visibleForWait(panel) && !panel.closest('[aria-hidden="true"]');
            if (value === 'false' ? shown : !shown || panel.closest('[aria-busy="true"]') ||
                panel.querySelector('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])')) return;
          }
        } else if (window.__wiseProbe?.getActiveInflight?.()) return;
        finish('ready');
      }
      function sample() {
        check();
        if (state.wake === wake) cancelSample = afterLayout(sample);
      }
      state.wake = wake;
      timer = setTimeout(() => finish('quiet'),probeMs);
      observer.observe(el,{attributes:true,attributeFilter:[job.key,'aria-controls','aria-busy','disabled']});
      sample();
    });
  }

  // A hit on an inner icon activates the same parent in a readiness probe
  // and in the real click. Neither can cross the requested boundary.
  function clickableAncestor(el, boundary) {
    if (!isNativeInteractive(el) && el.closest) {
      const clickable = el.closest('a[href], button, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label, [onclick]');
      if (clickable && !insideBoundary(clickable,boundary)) return null;
      if (clickable && isVisible(clickable)) {
        const cr = clickable.getBoundingClientRect();
        if (cr.width <= 720 && cr.height <= 420) return clickable;
      }
    }
    return el;
  }

  // A native click crosses the UI and WebContent queues. Verify each phase
  // on the page: a pointer handler can recycle a row before the next event.
  let pendingClick, clickSerial = 0;
  const nativeClickEvents = ['pointerdown','mousedown','pointerup','mouseup','click','dblclick'];
  function armNativeClick(el,identity,boundary,x,y,localX,localY,opts,localControl) {
    pendingClick?.close('stale');
    const origin = actionScope(), owner = formOwner(el), win = ownerWin(el);
    const id = ++clickSerial, total = opts.double ? 2 : 1;
    const before = localControl && {
      checked:el.checked,
      values:['data-n','data-count','data-quantity','data-qty','data-value','data-step','data-index','data-page','data-state']
        .map(key=>[key,el.getAttribute(key)]),
    };
    let phase = 0, clicks = 0, failed, outcome, wake, timer, pressWake;
    const stop = [];
    function release() {
      if (pendingClick?.id === id) pendingClick = null;
    }
    // A blocked pointer handler can outlive a wall-clock timer. Give the
    // queued release a turn after WebContent resumes before expiring a
    // partial sequence. Never remove the guard in the first overdue task.
    function watchProgress() {
      clearTimeout(timer);
      timer = setTimeout(()=>{
        timer = setTimeout(()=>close(failed || 'incomplete'),150);
      },200);
    }
    function close(reason) {
      if (outcome) return;
      outcome = reason;
      pressWake?.();
      clearTimeout(timer);
      for (const dispose of stop) dispose();
      // If WebKit ran the receipt query between down and up, allow the
      // target's handler and default action to finish before sampling state.
      if (wake) setTimeout(wake,0);
      else timer = setTimeout(release,2000);
    }
    function result() {
      clearTimeout(timer);
      release();
      if (outcome !== 'delivered' || !before || !el.isConnected || origin !== actionScope() ||
          el.disabled || recordIdentity(el) !== identity.record || el.hasAttribute('aria-controls') ||
          el.closest('[aria-busy="true"],[aria-disabled="true"],[data-loading],[data-pending]') ||
          window.__wiseProbe?.getActiveInflight?.()) return outcome;
      const changed = before.checked !== el.checked || before.values.some(([key,value])=>{
        const next = el.getAttribute(key);
        return next !== value && (key === 'data-state' ? /^(open|closed|on|off|checked|unchecked)$/.test(next)
          : /^-?\d+(?:\.\d+)?$/.test(next));
      });
      return changed ? 'local' : outcome;
    }
    function capture(e) {
      if (!e.isTrusted || e.button !== 0 || (e.pointerType && e.pointerType !== 'mouse') ||
          (e.type === 'click' && e.detail === 0)) return;
      const top = e.currentTarget === window;
      if (Math.abs(e.clientX-(top?x:localX)) > 2 || Math.abs(e.clientY-(top?y:localY)) > 2) return;
      const type = e.type;
      // An earlier mouse sequence can end just before the queued down.
      // Its release is not part of this click and cannot authorize one.
      if (!failed && phase === 0 && clicks === 0 && (type === 'pointerup' || type === 'mouseup')) return;
      watchProgress();
      if (!failed) {
        const expected = type === 'pointerdown' ? 0 : type === 'mousedown' || type === 'pointerup' ? 1 :
          type === 'dblclick' ? 3 : 2;
        if (phase !== expected) failed = 'incomplete';
        else if (origin !== actionScope() || !el.isConnected || !e.composedPath().includes(el) ||
            !matchesIdentity(el,identity,inferRole(el)) || formOwner(el) !== owner ||
            !insideBoundary(el,boundary) || !ownsPoint(el,hitAt(x,y,el).el) ||
            (!opts.force && unavailable(el,opts.target))) failed = 'changed';
      }
      if (failed) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      if (type === 'pointerdown') { phase = 1; pressWake?.(); }
      if (type === 'pointerup') phase = 2;
      if (type === 'click') {
        clicks++;
        phase = clicks === total ? 3 : 0;
        if (total === 1) close(failed || 'delivered');
      }
      if (type === 'dblclick') close(failed || 'delivered');
    }
    function listen(target) {
      for (const type of nativeClickEvents) target.addEventListener(type,capture,true);
      stop.push(()=>{ for (const type of nativeClickEvents) target.removeEventListener(type,capture,true); });
    }
    if (window.__wiseProbe?.guardClick) stop.push(window.__wiseProbe.guardClick(capture));
    else listen(window);
    if (win !== window) listen(win);
    async function afterHover() {
      // CSS content images can briefly collapse while :hover loads a new
      // resource. Wait only for these controls, before sending any press.
      const entry = {path:[el],edits:[],contentOnly:true,marker:'data-wise-hover-'+Math.random().toString(36).slice(2)};
      const valid = () => !outcome && !phase && !failed && origin === actionScope() && el.isConnected &&
        matchesIdentity(el,identity,inferRole(el)) && formOwner(el) === owner && insideBoundary(el,boundary);
      const hit = () => ownsPoint(el,hitAt(x,y,el).el) && !unavailable(el,opts.target);
      if (!valid()) return false;
      try {
        if (!el.matches(':hover')) applyHoverStyles(entry);
        const deadline = performance.now()+150;
        while (!hit()) {
          if (!valid() || performance.now() >= deadline) return false;
          await new Promise(resolve=>setTimeout(resolve,8));
        }
      } finally {
        restoreHoverStyles(entry);
      }
      if (!valid() || !hit()) return false;
      watchProgress();
      return true;
    }
    function waitDown() {
      if (phase || failed || outcome) return true;
      return new Promise(resolve=>{
        const timeout = setTimeout(()=>resolve(false),60);
        pressWake = () => { clearTimeout(timeout); resolve(true); };
      });
    }
    pendingClick = {id,close,afterHover,waitDown,finish:()=>outcome ? result() :
      new Promise(resolve=>{wake=()=>resolve(result());})};
    watchProgress();
    return id;
  }
  function finishNativeClick(id) {
    return pendingClick?.id === id ? pendingClick.finish() : 'stale';
  }
  function checkNativeHover(id) {
    return pendingClick?.id === id && pendingClick.afterHover();
  }
  function waitNativeDown(id) {
    return pendingClick?.id === id && pendingClick.waitDown();
  }
  function discardNativeClick(id) {
    if (pendingClick?.id !== id) return;
    pendingClick.close('stale');
    pendingClick = null;
  }

  // Focus can itself open a picker or a modal. Never send a subsequent
  // pointer release into that surface. Distinguish receipt from retention.
  let pendingFocus, focusSerial = 0;
  function finishFocus(id) {
    if (pendingFocus?.id !== id) return changedEditor();
    const job = pendingFocus;
    pendingFocus = null;
    clearTimeout(job.expiry);
    return job.ready.then(job.read);
  }
  function focusControl(el,identity,boundary,opts,x,y) {
    const origin = actionScope(), owner = formOwner(el), win = ownerWin(el);
    const unchanged = () => el.isConnected && formOwner(el) === owner &&
      insideBoundary(el,boundary) && matchesIdentity(el,identity,inferRole(el));
    let received = false, wake;
    const observe = e => {
      if (e.isTrusted && e.composedPath()[0] === el) {
        received = true;
        if (wake) setTimeout(wake,0);
      }
    };
    if (win !== window) {
      try { win.focus(); } catch (_) {}
      if (origin !== actionScope()) return changedPage();
      if (!unchanged() || unavailable(el,opts.target) || !ownsPoint(el,hitAt(x,y,el).el)) return changedTarget();
    }
    fx.highlight(el,x,y,false,'聚焦 · ' + (identity.baseName || opts.target));
    function read() {
      if (origin !== actionScope()) return changedPage();
      if (!unchanged()) return changedTarget();
      const active = focusedElement(), focused = active === el;
      if (!focused && (!received || active !== el.ownerDocument.body)) return changedEditor();
      return {ok:true,target:opts.target,name:identity.baseName,focusOnly:true,focusReceived:received,focused};
    }
    if (focusedElement() === el) return read();
    win.addEventListener('focus',observe,true);
    try {
      el.focus({preventScroll:true});
    } catch (_) {
      win.removeEventListener('focus',observe,true);
      return {ok:false,stopBatch:true,stopRetry:true,error:'无法聚焦目标控件'};
    }
    // On the first activation WKWebView can set activeElement immediately,
    // then deliver focus after the UI process has activated the view.
    if (!received && focusedElement() === el && !el.ownerDocument.hasFocus()) {
      const id = ++focusSerial;
      const ready = new Promise(resolve=>{
        const timer = setTimeout(()=>wake(),180);
        wake = () => {
          clearTimeout(timer);
          win.removeEventListener('focus',observe,true);
          resolve();
        };
      });
      const expiry = setTimeout(()=>{ if (pendingFocus?.id === id) pendingFocus = null; },2000);
      pendingFocus = {id,ready,read,expiry};
      return {ok:true,pendingFocus:id};
    }
    win.removeEventListener('focus',observe,true);
    return read();
  }

  function click(opts = {}, resolved) {
    if (opts.focusOnly && (!opts.target || opts.native || opts.dryRun || opts.force || opts.double || opts.right)) {
      return {ok:false,stopBatch:true,stopRetry:true,error:'仅聚焦需要指定目标元素，不能与原生、强制、双击或右键选项组合'};
    }
    let el = null, boundary;
    let x = opts.x;
    let y = opts.y;
    let localX = x;
    let localY = y;
    let isCrossOriginIframe = false;
    if ((opts.within != null || opts.also != null) && !opts.target) return { ok: false, error: '限定区域时请指定目标元素' };
    if (opts.target) {
      const found = resolved && opts.within == null ? { el: resolved } : actionTarget(opts);
      if (found.ok === false) return found;
      el = found.el;
      boundary = found.boundary;
      if (!el) return { ok: false, notFound: true, error: '未找到目标元素: ' + opts.target };
      if (!opts.focusOnly) el = clickableAncestor(el, boundary);
      if (!el) return {ok:false,error:'可点击父元素位于指定操作区域外'};
      if (!acceptRetryTarget(opts,el)) return changedTarget();
      isCrossOriginIframe = el.tagName === 'IFRAME' && !el.contentDocument;
      const point = pointerPoint(el, opts, false, boundary);
      if (!point.ok) return point;
      ({ x, y, localX, localY } = point);
    } else if (Number.isFinite(x) && Number.isFinite(y)) {
      const hit = hitAt(x, y);
      if (!hit.el || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
        return { ok: false, error: '坐标处无元素: (' + x + ', ' + y + ')' };
      }
      ({ el, localX, localY, crossOrigin: isCrossOriginIframe } = hit);
      if (!acceptRetryTarget(opts,el)) return changedTarget();
      const error = !opts.force && unavailable(el, '(' + x + ', ' + y + ')');
      if (error) return error;
    } else {
      return { ok: false, error: 'click 需要 target 或 x/y 坐标' };
    }

    const identity = actionIdentity(el, inferRole(el), accessibleName(el));
    if (opts.focusOnly) {
      if (el.tagName === 'IFRAME') return {ok:false,error:'请指定框架内的可聚焦控件'};
      return focusControl(el,identity,boundary,opts,x,y);
    }
    const win = ownerWin(el);
    if (win !== window) {
      try { win.focus(); } catch (_) {}
    }
    const clickLabel = identity.baseName || opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')');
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
    const href = anchor && anchor.getAttribute('href') ? anchor.href : '';

    // Observe only the activated control, never the whole page. A focus ring,
    // hover style, disabled/loading state or a form submit is not a local result.
    const localControl = !opts.noWait && !opts.no_wait && !opts.right && !anchor &&
      !el.form && !el.closest('form') && win === window &&
      el.matches('button,input[type="checkbox"],input[type="radio"],[role="button"],[role="switch"],[role="tab"]');
    const activation = localControl && trackActivation(el);
    // dryRun（--native 模式）或跨域 iframe 时不派发合成 JS 点击，交由宿主原生 AppKit NSEvent 点击（isTrusted=true）
    if (opts.dryRun || isCrossOriginIframe) {
      const receipt = opts.nativeProbe && opts.dryRun && !opts.right && el.tagName !== 'IFRAME'
        && armNativeClick(el,identity,boundary,x,y,localX,localY,opts,localControl);
      return {
        ok: true,
        ...(receipt ? {nativeReceipt:receipt} : {}),
        ...(receipt && /^url\(/i.test(win.getComputedStyle(el).content) ? {checkHover:true} : {}),
        ...(receipt && !opts.double && focusedElement()?.matches('input,textarea,[contenteditable]') ? {waitDown:true} : {}),
        target: opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')'),
        tag: el.tagName.toLowerCase(),
        name: accessibleName(el),
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        url: location.href,
        ...(href ? { href } : {}),
        ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
        ...(isCrossOriginIframe ? { crossOriginIframe: true } : {}),
        ...(activation ? {activation} : {}),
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

    const wasChecked = el.checked;
    const controlChanges = localControl ? new MutationObserver(() => {}) : null;
    const origin = actionScope();
    // Mouse handlers run synchronously. In one document a mutation record
    // invalidates the last identity check before the next event, without
    // re-reading every ancestor, label and layout box six times per click.
    // Frames and shadow roots can depend on more than one tree.
    const edits = identity.root === document ? new MutationObserver(() => {}) : null;
    function stillTarget(checkPoint = true, final = false) {
      if (origin !== actionScope() || !el.isConnected) return false;
      const changed = !edits || edits.takeRecords().length > 0;
      if (changed || final) {
        if (!matchesIdentity(el, identity, inferRole(el)) || !insideBoundary(el,boundary)) return false;
      }
      return opts.force || (!changed && !checkPoint) || (ownsPoint(el, hitAt(x,y,el).el) &&
        !el.matches(':disabled') && !el.closest('[inert],[aria-disabled="true" i]'));
    }
    function interrupted(cancel = false) {
      controlChanges?.disconnect();
      if (cancel) {
        try { el.dispatchEvent(new win.PointerEvent('pointercancel', released)); } catch (_) {}
      }
      if (origin !== actionScope()) return {...changedPage(), dispatched:true};
      if (!el.isConnected || !matchesIdentity(el, identity, inferRole(el)) || !insideBoundary(el,boundary)) {
        return {...changedTarget(),dispatched:true};
      }
      return {ok:false, dispatched:true, error:'目标身份或落点发生变化，已停止点击'};
    }
    const released = { ...common, buttons: 0 };
    const clicks = opts.double && !opts.right ? 2 : 1;
    edits?.observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
    try {
      try { el.dispatchEvent(new win.PointerEvent('pointerover', released)); } catch (_) {}
      if (!stillTarget(false)) return interrupted();
      el.dispatchEvent(new win.MouseEvent('mouseover', released));
      for (let detail = 1; detail <= clicks; detail++) {
        // Hover and the first click of a double click can replace the row.
        if (!stillTarget()) return interrupted();
        let compatibility = true;
        try { compatibility = el.dispatchEvent(new win.PointerEvent('pointerdown', common)); } catch (_) {}
        if (!stillTarget()) return interrupted(true);
        const focus = compatibility && el.dispatchEvent(new win.MouseEvent('mousedown', { ...common, detail }));
        if (!stillTarget(false)) return interrupted(true);
        if (focus && typeof el.focus === 'function') {
          try { el.focus({ preventScroll: true }); } catch (_) {}
          if (!stillTarget(false)) return interrupted(true);
        }
        try { el.dispatchEvent(new win.PointerEvent('pointerup', released)); } catch (_) {}
        if (!stillTarget(false)) return interrupted();
        if (compatibility) el.dispatchEvent(new win.MouseEvent('mouseup', { ...released, detail }));
        // CSSOM and focus effects need not mutate the DOM. Always do the
        // full hit and identity check immediately before activation.
        if (!stillTarget(true,true)) return interrupted();
        if (detail === clicks) edits?.disconnect();
        if (detail === 1) controlChanges?.observe(el, { attributes: true, attributeOldValue: true });
        el.dispatchEvent(new win.MouseEvent(opts.right ? 'contextmenu' : 'click', { ...released, detail }));
      }
      if (clicks === 2 && stillTarget(true,true)) el.dispatchEvent(new win.MouseEvent('dblclick', { ...released, detail: 2 }));
    } finally {
      edits?.disconnect();
    }

    const changes = controlChanges?.takeRecords();
    controlChanges?.disconnect();
    const localChange = localControl && el.isConnected && !el.disabled &&
      !el.closest('[aria-busy="true"],[aria-disabled="true"],[data-loading],[data-pending]') &&
      !window.__wiseProbe?.getActiveInflight?.() &&
      (el.checked !== wasChecked || changes.some(({ attributeName: key, oldValue }) => {
        const value = el.getAttribute(key);
        if (value === oldValue) return false;
        if (/^aria-(checked|pressed|expanded|selected)$/.test(key)) return true;
        // Numeric widget values and explicit toggle states. Ignore unrelated
        // analytics, style and loading attributes.
        return (/^data-(n|count|quantity|qty|value|step|index|page)$/.test(key) && /^-?\d+(?:\.\d+)?$/.test(value)) ||
          (key === 'data-state' && /^(open|closed|on|off|checked|unchecked)$/.test(value));
      }));
    return {
      ok: true,
      ...(activation ? {activation} : {}),
      ...(localChange && !el.hasAttribute('aria-controls') ? { localChange: true } : {}),
      target: opts.target || ('(' + Math.round(x) + ',' + Math.round(y) + ')'),
      tag: el.tagName.toLowerCase(),
      name: accessibleName(el),
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      url: location.href,
      ...(href ? { href } : {}),
      ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
    };
  }

  function setNativeValue(el, value) {
    const prev = el.value;
    const win = ownerWin(el);
    const proto = el.tagName === 'TEXTAREA'
      ? win.HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? win.HTMLSelectElement.prototype
        : win.HTMLInputElement.prototype;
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

  function focusedElement() {
    let el = document.activeElement || document.body;
    for (;;) {
      const inner = el?.shadowRoot?.activeElement ||
        (el?.tagName === 'IFRAME' && el.contentDocument?.activeElement);
      if (!inner || inner === el) return el;
      el = inner;
    }
  }

  // DOM selection offsets are UTF-16 units. Delete a whole user-perceived
  // character (including combining marks and joined emoji) around the caret.
  let segmenter;
  function deletionRange(value, start, end, backward) {
    if (start !== end) return [start, end];
    const i = backward ? start - 1 : start;
    if (i < 0 || i >= value.length) return [start, end];
    if (typeof Intl.Segmenter === 'function') {
      segmenter ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      const segment = segmenter.segment(value).containing?.(i);
      if (segment) return [segment.index, segment.index + segment.segment.length];
    }
    const from = i > 0 && value.codePointAt(i - 1) > 0xffff ? i - 1 : i;
    return [from, from + (value.codePointAt(from) > 0xffff ? 2 : 1)];
  }

  // A focus or input handler may bind the same editor to another record.
  // Check the actual field again between event delivery and the default edit.
  function editorFocused(el) {
    const active = focusedElement();
    if (active === el) return true;
    // A nested editable region may share its parent editing host.
    return el.isContentEditable && active?.isContentEditable && active.contains(el);
  }

  function selectionInEditor(el) {
    const selection = el.getRootNode().getSelection?.() || ownerWin(el).getSelection();
    return selection?.rangeCount && el.contains(selection.anchorNode) && el.contains(selection.focusNode);
  }

  function editorTarget(opts) {
    if (!opts.target && opts.within == null && opts.also == null) return {el:focusedElement()};
    return actionTarget(opts);
  }

  function editorGuard(el, boundary) {
    const identity = actionIdentity(el,inferRole(el)), owner = formOwner(el);
    const editable = el.isContentEditable || el.matches('input,textarea,select');
    return () => el.isConnected && (!editable || editorFocused(el)) &&
      insideBoundary(el,boundary) && formOwner(el) === owner && matchesIdentity(el,identity,inferRole(el));
  }

  function changedEditor() {
    return {ok:false,dispatched:true,stopBatch:true,error:'目标字段、焦点或所属记录发生变化，已停止后续操作'};
  }

  function editSelection(el, inputType, data, replace, valid) {
    const origin = actionScope();
    const win = ownerWin(el);
    const value = el.value;
    let start = replace ? 0 : el.selectionStart ?? value.length;
    let end = replace ? value.length : el.selectionEnd ?? start;
    if (data === null) {
      [start, end] = deletionRange(value, start, end, inputType === 'deleteContentBackward');
      if (start === end) return;
    }
    const init = { bubbles: true, composed: true, inputType, data };
    if (!el.dispatchEvent(new win.InputEvent('beforeinput', { ...init, cancelable: true })) ||
        origin !== actionScope() || !valid() || el.value !== value || el.readOnly || el.matches(':disabled')) return;
    const text = data ?? '';
    setNativeValue(el, value.slice(0, start) + text + value.slice(end));
    const caret = start + text.length;
    try { el.setSelectionRange(caret, caret); } catch (_) {}
    el.dispatchEvent(new win.InputEvent('input', init));
  }

  // Older widgets still read which/keyCode for navigation. WebKit can
  // ignore legacy constructor fields on synthetic keyboard events.
  const keyNumbers = new Map(Object.entries({
    Backspace:8,Tab:9,Enter:13,Escape:27,' ':32,PageUp:33,PageDown:34,
    End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,
    Insert:45,Delete:46,
  }));
  function dispatchKey(el, key, opts = {}, performDefault, valid) {
    const origin = actionScope();
    const win = ownerWin(el);
    const init = {
      key,
      composed: true,
      code: key === ' ' ? 'Space' : /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() :
        /^[0-9]$/.test(key) ? 'Digit' + key : key,
      keyCode: keyNumbers.get(key) ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0),
      bubbles: true,
      cancelable: true,
      ctrlKey: Boolean(opts.ctrl),
      metaKey: Boolean(opts.meta),
      altKey: Boolean(opts.alt),
      shiftKey: Boolean(opts.shift),
    };
    function send(target,type) {
      const number = type === 'keypress' && key.length === 1 ? key.charCodeAt(0) : init.keyCode;
      const event = new (ownerWin(target).KeyboardEvent)(type,{...init,keyCode:number,which:number});
      for (const name of ['which','keyCode']) {
        if (number && event[name] !== number) Object.defineProperty(event,name,{value:number});
      }
      return target.dispatchEvent(event);
    }
    let prevented = !send(el,'keydown');
    if (origin !== actionScope() || (valid && !valid())) return true;
    if (!prevented && (key === 'Enter' || key.length === 1)) {
      prevented = !send(el,'keypress');
    }
    if (origin !== actionScope() || (valid && !valid())) return true;
    if (!prevented && el.isConnected) performDefault?.();
    if (origin !== actionScope() || (key !== 'Tab' && valid && !valid())) return true;
    const upTarget = key === 'Tab' ? focusedElement() || el : el;
    send(upTarget,'keyup');
    return prevented;
  }

  function fill(opts = {}, el) {
    const origin = actionScope();
    let boundary;
    if (!el) {
      const found = actionTarget(opts);
      if (found.ok === false) return found;
      el = found.el;
      boundary = found.boundary;
    }
    if (!el) return { ok: false, notFound: true, error: '未找到输入框元素: ' + opts.target };
    if (!acceptRetryTarget(opts,el)) return changedTarget();
    const error = unavailable(el, opts.target, true);
    if (error) return error;
    if (!el.isContentEditable && !el.matches('input:not([type="file" i]),textarea,select')) {
      return { ok: false, error: '目标不是可填写字段: ' + opts.target };
    }
    const identity = actionIdentity(el, inferRole(el));
    const owner = formOwner(el);
    const sameField = () => el.isConnected && formOwner(el) === owner && insideBoundary(el, boundary) &&
      matchesIdentity(el, identity, inferRole(el));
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
    if (origin !== actionScope()) return changedPage();
    if (!sameField() || !editorFocused(el) || unavailable(el, opts.target, true)) return changedEditor();
    const value = String(opts.value ?? '');
    const append = opts.append === true;
    const asHtml = opts.html === true;
    const inputType = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';

    if (inputType === 'checkbox' || inputType === 'radio') {
      const wantChecked = /^(true|1|yes|on|checked)$/i.test(value.trim());
      if (Boolean(el.checked) !== wantChecked) {
        el.click();
      }
      if (origin !== actionScope()) return changedPage();
      if (!sameField()) return changedEditor();
      if (Boolean(el.checked) !== wantChecked) return { ok: false, dispatched: true, error: '未能设置选中状态: ' + opts.target };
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
            composed: true,
            clipboardData: dt,
          });
          applied = !el.dispatchEvent(ev);
        } catch (_) {}
      }
      if (origin !== actionScope()) return changedPage();
      if (!sameField()) return changedEditor();
      if (!applied) {
        if (!editorFocused(el) || !selectionInEditor(el) || !el.isContentEditable) return changedEditor();
        try {
          applied = doc.execCommand(asHtml ? 'insertHTML' : 'insertText', false, value);
        } catch (_) {}
      }
      if (origin !== actionScope()) return changedPage();
      if (!sameField()) return changedEditor();
      if (!applied) {
        if (!editorFocused(el) || !selectionInEditor(el) || !el.isContentEditable) return changedEditor();
        if (asHtml) {
          el.innerHTML = append ? (el.innerHTML || '') + value : value;
        } else {
          const next = append ? (el.textContent || '') + value : value;
          el.textContent = next;
        }
        el.dispatchEvent(new win.InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
        if (origin !== actionScope()) return changedPage();
        if (!sameField()) return changedEditor();
      }
    } else {
      const previous = el.value;
      const next = append ? previous + value : value;
      if (next && /^(number|date|time|month|week|datetime-local)$/.test(inputType)) {
        const probe = doc.createElement('input');
        probe.type = inputType;
        probe.value = next;
        if (!probe.value) return {ok:false, dispatched:true, error:'输入格式不适用于 ' + inputType};
      }
      const init = { bubbles:true, composed:true, inputType:'insertText', data:value };
      const allowed = el.tagName === 'SELECT' || el.dispatchEvent(new win.InputEvent('beforeinput', { ...init, cancelable:true }));
      if (origin !== actionScope()) return changedPage();
      if (!sameField() || !editorFocused(el)) return changedEditor();
      if (!allowed || el.value !== previous || unavailable(el, opts.target, true)) {
        return {ok:false, dispatched:true, error:'页面阻止了输入或字段已变化，已停止写入'};
      }
      setNativeValue(el, next);
      if (next && !el.value) return {ok:false, dispatched:true, error:'字段无法接受该输入值'};
      el.dispatchEvent(new win.InputEvent('input', init));
      if (origin !== actionScope()) return {...changedPage(), filledCount:1};
      if (!sameField()) return {...changedEditor(),filledCount:1};
      el.dispatchEvent(new win.Event('change', { bubbles:true }));
      if (origin !== actionScope()) return {...changedPage(), filledCount:1};
      if (!sameField()) return {...changedEditor(),filledCount:1};
      if (next && !el.value) return {ok:false, dispatched:true, error:'页面已替换字段或拒绝输入'};
    }

    let mayOpenNewTab = false;
    if (opts.enter) {
      if (origin !== actionScope()) return changedPage();
      if (!sameField() || !editorFocused(el)) return {...changedEditor(),filledCount:1};
      const form = owner.tagName === 'FORM' ? owner : null;
      mayOpenNewTab = Boolean(form && String(form.getAttribute('target') || '').trim().toLowerCase() === '_blank');
      // Handlers often requestSubmit() or click a search button themselves
      // without cancelling keydown. Observe that activation before falling back.
      let handled = false, prevented;
      const activated = () => { handled = true; };
      const root = el.getRootNode();
      root.addEventListener('click', activated, true);
      root.addEventListener('submit', activated, true);
      try {
        prevented = dispatchKey(el, 'Enter', {}, undefined, editorGuard(el,boundary));
      } finally {
        root.removeEventListener('click', activated, true);
        root.removeEventListener('submit', activated, true);
      }
      if (!handled && !prevented && origin === actionScope() && el.isConnected &&
          formOwner(el) === owner && matchesIdentity(el, identity, inferRole(el)) &&
          insideBoundary(el, boundary) && (!form || insideBoundary(form, boundary))) {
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
            const matched = [];
            for (const b of btns) {
              if (!insideBoundary(b, boundary) || !isVisible(b) || b === el) continue;
              const txt = cleanText(b.textContent || b.getAttribute('aria-label') || '', 20).toLowerCase();
              const cls = String(b.className || '').toLowerCase();
              if (b.form || unavailable(b, '搜索')) continue;
              if (/^(搜索|search|找商品|查询|百度一下|go)$/.test(txt) || cls.includes('search')) matched.push(b);
            }
            if (matched.length > 1) return {ok:false, dispatched:true, error:'多个搜索按钮，请明确指定操作目标'};
            if (matched.length === 1) {
              const result = click({target:'搜索按钮'}, matched[0]);
              if (!result.ok) return {ok:false, dispatched:true, error:result.error};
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

  // A continuation only retains element handles and progress, never a copy
  // of the form payload. A lost receipt must not reopen a menu or replay fields.
  let pendingInput;
  function clearPendingInput() {
    clearTimeout(pendingInput?.timer);
    pendingInput = null;
  }
  function deferInput(job, failure) {
    clearPendingInput();
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    pendingInput = { job, id, timer: setTimeout(clearPendingInput, 2500) };
    return { ...failure, ok: false, dispatched: true, resumeId: id };
  }
  function resumeInput({ id, args }) {
    if (!pendingInput || pendingInput.id !== id) {
      return { ok: false, dispatched: true, error: '页面或输入任务已变化，已停止操作' };
    }
    const { job } = pendingInput;
    clearPendingInput();
    return job.kind === 'form' ? fillForm(args, job) : choosePopup(args, job);
  }

  // Cache only the last large native menu. Reading takeRecords closes the
  // same-task race when a change handler replaces options inside runDomBatch.
  let optionCache;
  function clearOptionCache() {
    if (!optionCache) return;
    optionCache.observer.disconnect();
    clearTimeout(optionCache.timer);
    optionCache = null;
  }
  function optionIndex(el, native) {
    if (native && optionCache?.el === el && !optionCache.observer.takeRecords().length) {
      return optionCache.index;
    }
    const rows = [], values = new Map(), labels = new Map();
    const put = (map, key, row) => {
      if (key == null) return;
      const hits = map.get(key);
      if (hits) hits.push(row);
      else map.set(key, [row]);
    };
    const options = native ? el.options : el.querySelectorAll('[role="option"]');
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      if (!native && (opt.closest('[role="listbox"]') !== el || !isVisible(opt) ||
          opt.closest('[aria-hidden="true"]'))) continue;
      const label = native ? opt.label : accessibleName(opt);
      const value = native ? opt.value : opt.getAttribute('data-value') ?? opt.getAttribute('value');
      const row = { opt, value, label: cleanText(label, Infinity), index: rows.length };
      rows.push(row);
      put(values, value, row);
      put(labels, row.label, row);
    }
    const index = { rows, values, labels };
    if (native && rows.length >= 64 && rows.length <= 50000) {
      clearOptionCache();
      const observer = new MutationObserver(clearOptionCache);
      observer.observe(el, { childList:true, subtree:true, characterData:true,
        attributes:true, attributeFilter:['label','value'] });
      optionCache = { el, index, observer, timer:setTimeout(clearOptionCache, 2000) };
    }
    return index;
  }
  function matchChoice(index, opts, input) {
    const want = String(input);
    const by = opts.by || 'auto';
    const label = cleanText(want, Infinity);
    let hits;
    if (by === 'index') {
      if (!/^(0|[1-9]\d*)$/.test(want)) return { ok:false, error:'选项序号应为从 0 开始的整数' };
      const i = Number(want);
      const opt = index.nativeOptions?.[i];
      const row = opt ? { opt, value:opt.value, label:cleanText(opt.label, Infinity), index:i } : index.rows?.[i];
      if (row) hits = [row];
    } else if (by === 'value') hits = index.values.get(want);
    else if (by === 'label') hits = index.labels.get(label);
    else if (by === 'auto') {
      const values = index.values.get(want), labels = index.labels.get(label);
      hits = values && labels ? [...new Set([...values, ...labels])] : values || labels;
      if (!hits && label) {
        const lower = label.toLowerCase();
        hits = index.rows.filter(row => row.label.toLowerCase().includes(lower));
      }
    } else return { ok:false, error:'by 仅支持 auto、value、label、index' };
    if (hits?.length > 1 && opts.strict !== false) {
      return { ok:false, ambiguous:true, error:'匹配多个选项，请用 --by value、label 或 index 指定唯一选项' };
    }
    const row = hits?.[0];
    if (!row || row.opt.matches(':disabled') || row.opt.closest('[aria-disabled="true" i],[inert]')) {
      return { ok:false, notFound:true, error:'未找到可用选项: ' + want };
    }
    return row;
  }

  function choiceReceipt(opts, value, label, detail = {}) {
    // The host uses "label" for the tab identifier. Keep the selected
    // labels available for both coalesced and standalone commands.
    return {ok:true, target:opts.target, value, label, optionLabel:label,
      name:cleanText(Array.isArray(label) ? label.join('、') : label), ...detail};
  }

  function choosePopup(opts, job) {
    const { el, boundary, identity, owner } = job;
    const stop = error => ({ok:false, dispatched:true, error});
    const wait = error => opts.noWait || opts.no_wait ? stop(error) : deferInput(job, stop(error));
    // A button's displayed name can legitimately become its selected label.
    const currentIdentity = job.picked ? { ...identity, namedAction:false } : identity;
    if (!el.isConnected || !matchesIdentity(el, currentIdentity, inferRole(el)) ||
        !insideBoundary(el, boundary) || formOwner(el) !== owner) return stop('下拉控件已变化，已停止选择');
    if (job.picked) {
      const { opt, value, label } = job.picked;
      const current = el.value || el.getAttribute('data-value') || accessibleName(el);
      const chosen = (opt.getAttribute('aria-selected') === 'true' || opt.getAttribute('aria-checked') === 'true') &&
        accessibleName(opt) === label && (opt.getAttribute('data-value') ?? opt.getAttribute('value')) === value;
      const committed = current !== job.previous && (current === label || (value != null && current === value));
      if (chosen || committed) return choiceReceipt(opts, value ?? label, label, {custom:true});
      return wait('页面尚未确认选项，已停止重复点击');
    }
    const root = el.getRootNode();
    const ids = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').trim();
    if (job.ids && ids !== job.ids) return stop('下拉列表关联已变化，已停止选择');
    if (ids) job.ids = ids;
    const lists = new Set();
    if (el.matches('[role="listbox"]')) lists.add(el);
    for (const id of ids.split(/\s+/).filter(Boolean)) {
      const nodes = root.querySelectorAll('#' + CSS.escape(id));
      if (nodes.length > 1) return stop('下拉列表标识重复');
      const panel = nodes[0];
      if (panel?.matches('[role="listbox"]')) lists.add(panel);
      else if (panel) for (const node of panel.querySelectorAll('[role="listbox"]')) lists.add(node);
    }
    if (!ids) for (const node of el.querySelectorAll('[role="listbox"]')) lists.add(node);
    const visible = [...lists].filter(node => isVisible(node) && !node.closest('[aria-hidden="true"]'));
    if (visible.length > 1) return stop('关联了多个可见下拉列表');
    const list = visible[0];
    if (list && !insideBoundary(list, boundary)) return stop('下拉列表位于指定操作区域外');
    if (!list) {
      if (!job.opened && el.getAttribute('aria-expanded') !== 'true') {
        // APG-style widgets can bind their only click handler on window.load.
        // Once clicked, a popup cannot safely be re-opened by a retry.
        if (opts.awaitPopupLoad && el.ownerDocument.readyState !== 'complete' && !el.onclick) {
          return {ok:false, notFound:true, awaitingLoad:true, error:'下拉控件正在初始化'};
        }
        const opened = click({target:opts.target}, el);
        if (!opened.ok) return opened;
        job.opened = true;
        return choosePopup(opts, job);
      }
      job.opened = true;
      return wait('等待关联的下拉列表出现');
    }
    if (list.getAttribute('aria-busy') === 'true') return wait('下拉列表正在加载');
    const row = matchChoice(optionIndex(list, false), opts, opts.value);
    if (row.notFound) return wait(row.error);
    if (row.ok === false) return { ...row, dispatched:true };
    if (row.opt.getAttribute('aria-selected') === 'true' || row.opt.getAttribute('aria-checked') === 'true') {
      return choiceReceipt(opts, row.value ?? row.label, row.label, {custom:true});
    }
    job.previous = el.value || el.getAttribute('data-value') || accessibleName(el);
    const result = click({target:'下拉选项'}, row.opt);
    if (result.notFound && !result.dispatched) return wait(result.error);
    if (!result.ok) return { ...result, dispatched:true };
    job.picked = row;
    return choosePopup(opts, job);
  }

  function select(opts = {}, el, batched = false) {
    let boundary;
    if (!el) {
      const found = actionTarget(opts);
      if (found.ok === false) return found;
      el = found.el;
      boundary = found.boundary;
    }
    if (!el) return { ok:false, notFound:true, error:'未找到下拉选择元素: ' + opts.target };
    if (!acceptRetryTarget(opts,el)) return changedTarget();
    const error = unavailable(el, opts.target, true);
    if (error) return error;
    const multiple = Array.isArray(opts.value);
    const wanted = multiple ? opts.value : [opts.value];
    if (!['auto','value','label','index'].includes(opts.by ?? 'auto')) {
      return {ok:false, error:'by 仅支持 auto、value、label、index'};
    }
    if (opts.by === 'index' && wanted.some(v => !/^(0|[1-9]\d*)$/.test(String(v)))) {
      return {ok:false, error:'选项序号应为从 0 开始的整数'};
    }
    if (wanted.some(v => typeof v !== 'string' && typeof v !== 'number')) {
      return {ok:false, error:'请指定选项名称、值或序号'};
    }
    if (multiple && !(el.tagName === 'SELECT' && el.multiple)) {
      return {ok:false, error:'只有多选列表支持选项数组'};
    }
    const identity = actionIdentity(el, inferRole(el));
    const owner = formOwner(el);
    if (el.tagName !== 'SELECT') {
      if (!el.matches('[role="combobox"],[role="listbox"],[aria-haspopup="listbox"]')) {
        return {ok:false, error:'目标不是下拉选择控件，请使用 click 操作普通元素'};
      }
      if (batched) return {ok:false, needsHost:true};
      return choosePopup(opts, {kind:'popup', el, boundary, identity, owner});
    }
    // Direct index lookups do not require scanning even a very large menu.
    const index = opts.by === 'index' ? { nativeOptions:el.options } : optionIndex(el, true);
    const matched = new Map();
    for (const input of wanted) {
      const row = matchChoice(index, opts, input);
      if (row.ok === false) return row;
      matched.set(row.opt, row);
    }
    const rows = [...matched.values()].sort((a,b) => a.index - b.index);
    ensureInView(el);
    fx.highlight(el, undefined, undefined, false, '选择 · ' + cleanText(rows.map(r => r.label).join('、'), 28));
    const win = ownerWin(el);
    const previous = el._valueTracker ? el.value : undefined;
    // Assigning .value silently selects the first option sharing that value.
    const setter = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'selectedIndex').set;
    setter.call(el, rows[0]?.index ?? -1);
    for (let i = 1; i < rows.length; i++) rows[i].opt.selected = true;
    try { el._valueTracker?.setValue(previous); } catch (_) {}
    const valid = () => el.isConnected && formOwner(el) === owner && insideBoundary(el,boundary) &&
      matchesIdentity(el,identity,inferRole(el)) && (!el.multiple || el.selectedOptions.length === rows.length) &&
      rows.every(row => row.opt.selected && row.opt.closest('select') === el &&
        row.opt.value === row.value && cleanText(row.opt.label, Infinity) === row.label);
    const failed = { ok:false, dispatched:true, error:'页面改变了已选项或目标记录，已停止操作' };
    if (!valid()) return failed;
    el.dispatchEvent(new win.Event('input', { bubbles:true, composed:true }));
    if (!valid()) return failed;
    el.dispatchEvent(new win.Event('change', { bubbles:true }));
    if (!valid()) return failed;
    return multiple
      ? choiceReceipt(opts, rows.map(r => r.value), rows.map(r => r.label))
      : choiceReceipt(opts, rows[0].value, rows[0].label, {index:rows[0].index});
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
    if (lower === 'esc' || lower === 'escape') res.key = 'Escape';
    else if (lower === 'space' || lower === 'spacebar') res.key = ' ';
    else if (lower === 'del' || lower === 'delete') res.key = 'Delete';
    else if (lower === 'return' || lower === 'enter') res.key = 'Enter';
    else if (lower === 'backspace') res.key = 'Backspace';
    else if (lower === 'tab') res.key = 'Tab';
    else if (/^(arrow)?(up|down|left|right)$/.test(lower)) {
      const dir = lower.replace(/^arrow/,'');
      res.key = 'Arrow' + dir[0].toUpperCase() + dir.slice(1);
    } else if (lower === 'home' || lower === 'end' || lower === 'insert') {
      res.key = lower[0].toUpperCase() + lower.slice(1);
    } else if (lower === 'pageup' || lower === 'pagedown') res.key = lower === 'pageup' ? 'PageUp' : 'PageDown';
    return res;
  }

  function press(opts = {}) {
    const origin = actionScope();
    const found = editorTarget(opts);
    if (found.ok === false) return found;
    const {el, boundary} = found;
    if (!el) return { ok: false, notFound: Boolean(opts.target), error: '未找到目标元素' };
    if (!acceptRetryTarget(opts,el)) return changedTarget();
    const valid = editorGuard(el,boundary);
    const parsed = parseKeyCombo(opts.key, opts);
    if (!parsed.key) return { ok: false, error: '缺少 key 参数' };
    if (opts.target) {
      const error = unavailable(el, opts.target);
      if (error) return error;
    }
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (opts.target && typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    if (origin !== actionScope()) return changedPage();
    if (!valid()) return changedEditor();

    if (opts.dryRun) {
      const formTarget = el.closest && el.closest('form')
        ? String(el.closest('form').getAttribute('target') || '').trim().toLowerCase()
        : '';
      return {
        ok: true,
        key: parsed.key,
        modifiers: { ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift },
        activeTag: ((focusedElement() || el).tagName || '').toLowerCase(),
        ...(formTarget === '_blank' ? { mayOpenNewTab: true } : {}),
      };
    }

    const key = parsed.key;
    const lower = key.toLowerCase();
    const isEditable = el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';

    dispatchKey(el, key, parsed, () => {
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
      } else if ((key === 'Backspace' || key === 'Delete') && isEditable &&
          !el.readOnly && el.getAttribute('aria-readonly') !== 'true') {
        if (el.isContentEditable) {
          try { doc.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete', false); } catch (_) {}
        } else {
          editSelection(el, key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward', null, false, valid);
        }
      } else if (key === 'Tab') {
        const all = [];
        collectElements(document.body, all, Infinity);
        const focusables = all.filter(c =>
          (c.tabIndex >= 0 || (!c.hasAttribute('tabindex') && c.isContentEditable && !c.parentElement?.isContentEditable)) &&
          !(c.tagName === 'IFRAME' && c.contentDocument) &&
          !c.matches(':disabled') && !c.closest('[inert]') && isVisible(c));
        const order = c => c.tabIndex > 0 ? c.tabIndex : Infinity;
        focusables.sort((a, b) => order(a) - order(b));
        if (focusables.length > 0) {
          const curIdx = focusables.indexOf(focusedElement() || el);
          const nextIdx = parsed.shift
            ? (curIdx <= 0 ? focusables.length - 1 : curIdx - 1)
            : (curIdx + 1) % focusables.length;
          const nextEl = focusables[nextIdx];
          if (nextEl && typeof nextEl.focus === 'function') {
            try { nextEl.focus(); } catch (_) {}
            fx.highlight(nextEl, undefined, undefined, false);
          }
        }
      } else if (key === 'Enter' && el.tagName !== 'TEXTAREA' && !el.isContentEditable && el.closest && el.closest('form')) {
        try { el.closest('form').requestSubmit(); } catch (_) {}
      }
    }, valid);
    if (origin !== actionScope() && (key === 'Backspace' || key === 'Delete') && isEditable) return changedPage();
    if (origin === actionScope() && key !== 'Tab' && !valid()) return changedEditor();
    const formTarget = key === 'Enter' && el.closest && el.closest('form')
      ? String(el.closest('form').getAttribute('target') || '').trim().toLowerCase()
      : '';
    return {
      ok: true,
      key,
      modifiers: { ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift },
      activeTag: ((focusedElement() || el).tagName || '').toLowerCase(),
      ...(formTarget === '_blank' ? { mayOpenNewTab: true } : {}),
    };
  }

  // AppKit accepts mouseMoved: even in a background window where WebKit
  // drops the event. Check the page before synthesizing any events.
  let pendingHover, simulatedHover, hoverRead, hoverSerial = 0;
  function discardHoverProbe() {
    if (!pendingHover) return;
    clearTimeout(pendingHover.timer);
    pendingHover.stop();
    pendingHover = null;
  }

  function clearHover() {
    discardHoverProbe();
    discardHoverRead();
    clearSimulatedHover();
  }

  function discardHoverRead() {
    if (!hoverRead) return;
    clearTimeout(hoverRead.timer);
    hoverRead = null;
  }

  function clearSimulatedHover() {
    const prev = simulatedHover;
    simulatedHover = null;
    if (!prev) return;
    clearTimeout(prev.timer);
    prev.stop();
    restoreHoverStyles(prev);
  }

  function restoreHoverStyles(prev) {
    for (const [rule, before, after] of prev.edits) {
      // Never overwrite an intervening stylesheet update made by the page.
      try { if (rule.selectorText === after) rule.selectorText = before; } catch (_) {}
    }
    for (const node of prev.path) node.removeAttribute(prev.marker);
  }

  function hoverPath(el) {
    const path = [];
    for (let node = el; node; node = node.assignedSlot || node.parentElement ||
        node.getRootNode().host || node.ownerDocument.defaultView?.frameElement) path.push(node);
    return path;
  }

  // Preserve specificity, cascade order, @media and relative URLs. Extend
  // only :hover tokens in accessible stylesheets, never quoted attribute
  // values, escaped class names or opaque cross-origin sheets.
  function applyHoverStyles(entry) {
    const roots = new Set(entry.path.map(node => node.getRootNode()));
    const sheets = new Set();
    let remaining = 16000;
    function visit(group) {
      if (!group || remaining <= 0) return;
      let rules;
      try { rules = group.cssRules; } catch (_) { entry.opaque = true; return; }
      if (!rules) return;
      for (const rule of rules) {
        if (--remaining < 0) { entry.partial = true; break; }
        if (rule.styleSheet) sheets.add(rule.styleSheet);
        const before = rule.selectorText;
        if (before && /:hover/i.test(before) && (!entry.contentOnly || rule.style?.content)) {
          // Skip unrelated simple selectors without touching their CSSOM.
          // Leave lists and functional/nested selectors to the CSS parser.
          const simple = /^([a-zA-Z0-9.#_-]+):hover\b(?!-)/.exec(before);
          if (simple && !/[,\\]|:hover/i.test(before.slice(simple[0].length)) &&
              !entry.path.some(node => node.matches(simple[1]))) continue;
          const after = before.replace(/\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|:hover(?![\w-])/gi,
            token => token[0] === ':' ? ':is(:hover,[' + entry.marker + '])' : token);
          if (after !== before) {
            try {
              rule.selectorText = after;
              if (rule.selectorText !== before) entry.edits.push([rule,before,rule.selectorText]);
            } catch (_) { entry.partial = true; }
          }
        }
        if (rule.cssRules?.length) visit(rule);
      }
    }
    for (const root of roots) {
      for (const sheet of root.styleSheets || []) sheets.add(sheet);
      for (const sheet of root.adoptedStyleSheets || []) sheets.add(sheet);
    }
    for (const sheet of sheets) if (!sheet.disabled) visit(sheet);
    if (entry.edits.length) for (const node of entry.path) node.setAttribute(entry.marker, '');
  }

  function hoverValid(probe) {
    const {el,scope,identity,boundary} = probe;
    return scope === actionScope() && el.isConnected && matchesIdentity(el,identity,inferRole(el)) &&
      insideBoundary(el,boundary);
  }

  // An aria-controls relationship is explicit. An adjacent hidden item is
  // only a fast path when it actually appears, never a reason to wait longer.
  function hoverStatus(probe) {
    if (!probe || !hoverValid(probe) || (probe.simulation && simulatedHover !== probe.simulation)) return 'stale';
    const {el,links,neighbor} = probe;
    const current = (el.getAttribute('aria-controls') || '').trim();
    if (links && current !== links) return 'stale';
    const visible = panel => panel && visibleForWait(panel) && !panel.closest('[aria-hidden="true"],[aria-busy="true"]') &&
      !panel.querySelector('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])') && targetInScrollport(panel);
    if (current) {
      const root = el.getRootNode();
      return current.split(/\s+/).every(id => visible(root.getElementById(id))) ? 'ready' : 'pending';
    }
    return neighbor && el.nextElementSibling === neighbor && visible(neighbor) ? 'ready' : 'quiet';
  }

  function hoverResult(probe,result,simulation) {
    if (!hoverValid(probe)) {
      if (simulation && simulatedHover === simulation) clearSimulatedHover();
      return {...changedTarget(),dispatched:true};
    }
    if (!probe.snapshot) return result;
    hoverRead = {...probe,simulation,timer:setTimeout(discardHoverRead,4000)};
    return {...result,hoverId:probe.id,hoverStatus:hoverStatus(hoverRead)};
  }

  function hoverSnapshot({hoverId}) {
    if (!hoverRead || hoverRead.id !== hoverId) return changedTarget();
    const status = hoverStatus(hoverRead);
    if (status === 'stale' && hoverRead.simulation && simulatedHover === hoverRead.simulation) clearSimulatedHover();
    discardHoverRead();
    if (status === 'stale') return changedTarget();
    const snap = snapshot({interactive:true,viewport:true,summary:true,maxNodes:140,maxChars:16000});
    if (status === 'pending') snap.panelPending = true;
    return snap;
  }

  function finishHover({id}) {
    const probe = pendingHover;
    if (!probe || probe.id !== id) return {ok:false, dispatched:true, stopBatch:true, error:'悬停目标已过期'};
    discardHoverProbe();
    if (!hoverValid(probe)) return {...changedTarget(),dispatched:true};
    const {el, point, result} = probe;
    const {x,y,localX,localY} = point;
    const nativeHover = el.isConnected && el.matches(':hover');
    if (nativeHover || probe.received) {
      clearHover();
      return hoverResult(probe,{...result, nativeHover, hoverMode:nativeHover ? 'native' : 'native-event'});
    }
    const hit = hitAt(x,y,el);
    if (!ownsPoint(el,hit.el) || unavailable(el,result.target)) {
      return {ok:false, dispatched:true, stopBatch:true, error:'悬停前目标或落点发生变化'};
    }
    const prev = simulatedHover;
    const path = hoverPath(el);
    const same = prev && prev.path.length === path.length && path.every((n,i) => n === prev.path[i]);
    if (!same) clearHover();
    const win = ownerWin(el);
    const init = {bubbles:true, cancelable:true, composed:true, view:win, clientX:localX, clientY:localY,
      pointerId:1, pointerType:'mouse', isPrimary:true, buttons:0};
    function send(node, kind, relatedTarget) {
      const w = ownerWin(node);
      const enterLeave = kind === 'enter' || kind === 'leave';
      const args = {...init, view:w, bubbles:!enterLeave, cancelable:!enterLeave, composed:!enterLeave,
        relatedTarget:relatedTarget?.ownerDocument === node.ownerDocument ? relatedTarget : null};
      if (w.PointerEvent) {
        node.dispatchEvent(new w.PointerEvent('pointer'+kind, args));
        if (!hoverValid(probe)) return false;
      }
      node.dispatchEvent(new w.MouseEvent('mouse'+kind, args));
      return hoverValid(probe);
    }
    if (!same && prev?.el.isConnected) {
      if (!send(prev.el,'out',el)) return {...changedTarget(),dispatched:true};
      for (const node of prev.path) if (!path.includes(node) && !send(node,'leave',el)) return {...changedTarget(),dispatched:true};
    }
    if (!same) {
      // A trusted move may be the next native probe itself. Release only
      // the previous simulation, keeping the current receipt available.
      const takeover = e => {
        if (!e.isTrusted) return;
        // WKWebView sends trusted moves for a stationary mouse when its
        // frame is resized or repositioned. Client coordinates can jump
        // hundreds of pixels while the physical movement stays zero.
        if (e.type === 'pointermove' && e.pointerType === 'mouse' && !e.buttons &&
            e.movementX === 0 && e.movementY === 0) return;
        clearSimulatedHover();
      };
      const docs = new Set(path.map(node => node.ownerDocument));
      const listen = method => {
        for (const doc of docs) {
          doc[method]('pointermove',takeover,true);
          doc[method]('pointerdown',takeover,true);
          doc[method]('wheel',takeover,{capture:true,passive:true});
          doc.defaultView?.[method]('pagehide',takeover,true);
        }
      };
      const observer = new MutationObserver(() => {
        if (simulatedHover?.el === el && path.some(node => !node.isConnected)) clearSimulatedHover();
      });
      simulatedHover = {el, path, edits:[], marker:'data-wise-hover-' + Math.random().toString(36).slice(2),
        stop:() => { observer.disconnect(); listen('removeEventListener'); }};
      for (const node of path) if (node.parentNode) observer.observe(node.parentNode, {childList:true});
      listen('addEventListener');
      try { applyHoverStyles(simulatedHover); }
      catch (_) { simulatedHover.partial = true; }
    }
    const entry = simulatedHover;
    const interrupted = () => {
      if (simulatedHover === entry) clearSimulatedHover();
      return {...changedTarget(),dispatched:true};
    };
    clearTimeout(entry.timer);
    entry.timer = setTimeout(clearSimulatedHover, 30000);
    if (!same) {
      if (!send(el,'over',prev?.el)) return interrupted();
      for (let i=path.length-1; i>=0; i--) {
        if (!prev?.path.includes(path[i]) && !send(path[i],'enter',prev?.el)) return interrupted();
      }
    }
    if (!send(el,'move',null) || simulatedHover !== entry) return interrupted();
    return hoverResult(probe,{...result, nativeHover:false, hoverMode:entry.edits.length ? 'simulated-css' : 'simulated-events',
      ...(entry.opaque || entry.partial ? {partialStyles:true} : {})},entry);
  }

  function hover(opts = {}) {
    const found = actionTarget(opts);
    if (found.ok === false) return found;
    const el = found.el;
    if (!el) return { ok: false, notFound: true, error: '未找到悬停元素: ' + opts.target };
    if (!acceptRetryTarget(opts,el)) return changedTarget();
    const point = pointerPoint(el, opts, false, found.boundary);
    if (!point.ok) return point;
    discardHoverProbe();
    discardHoverRead();
    const {x,y} = point;
    const name = accessibleName(el);
    fx.highlight(el, x, y, false, '悬停 · ' + (name || opts.target));
    const result = {ok:true, target:opts.target, name, x:Math.round(x * 10) / 10, y:Math.round(y * 10) / 10};
    const id = state.refPrefix + '-' + ++hoverSerial;
    const doc = el.ownerDocument;
    const probe = pendingHover = {id,el,point,result,identity:actionIdentity(el,inferRole(el),name),
      scope:actionScope(),boundary:found.boundary,stop:() => {},timer:setTimeout(discardHoverProbe,4000)};
    if (opts.snapshot) {
      probe.snapshot = true;
      probe.links = (el.getAttribute('aria-controls') || '').trim();
      const neighbor = el.nextElementSibling;
      if (!probe.links && neighbor && !visibleForWait(neighbor)) probe.neighbor = neighbor;
    }
    if (!opts.nativeProbe) return finishHover({id});
    const receive = e => {
      if (e.isTrusted && e.composedPath().includes(el)) probe.received = true;
    };
    for (const type of ['pointerover','mousemove']) doc.addEventListener(type,receive,true);
    probe.stop = () => {
      for (const type of ['pointerover','mousemove']) doc.removeEventListener(type,receive,true);
    };
    return {ok:true,id,x,y};
  }

  function findBestScrollContainer() {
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

  function scrollMetrics(container) {
    const scrollX = Math.round(container ? container.scrollLeft : window.scrollX);
    const scrollY = Math.round(container ? container.scrollTop : window.scrollY);
    const scrollHeight = (container || document.documentElement).scrollHeight;
    const clientHeight = container ? container.clientHeight : window.innerHeight;
    return { ok: true, scrollX, scrollY, scrollHeight, clientHeight,
      atBottom: scrollY + clientHeight >= scrollHeight - 4 };
  }

  // WebKit quantizes the scaled offset before exposing scrollTop/Left.
  // At zoom < 1, truncating a second time when cancelling can move the
  // page by several logical pixels. Aim at the nearest reachable offset.
  function scrollZoom(box) {
    // The document offsets already use viewport pixels, even on a zoomed html.
    return box === box.ownerDocument.scrollingElement ? 1 : box.currentCSSZoom;
  }

  function scrollGridOffset(box, offset, preserve = false) {
    const zoom = scrollZoom(box);
    if (!(zoom > 0 && zoom < 1) || !offset) return offset;
    const scaled = Math.abs(offset) * zoom;
    // WebKit truncates the logical readback. Recover its original grid
    // cell when holding position, allowing one float32 unit of round-off.
    let cell = preserve ? Math.ceil(scaled * (1 - 2 ** -23)) : Math.round(scaled);
    // CSS zoom is exposed as float32. A grid cell at an integral CSS
    // coordinate can otherwise appear one pixel below its actual readback.
    const readback = n => Math.floor(n / zoom * (1 + 2 ** -24));
    const lower = readback(cell), upper = readback(cell + 1);
    if (!preserve && Math.abs(offset) - lower > upper - Math.abs(offset)) cell++;
    return Math.sign(offset) * cell / zoom;
  }

  function scrollToGrid(box, axis, goal, behavior) {
    scrollGridAxes(box,{[axis]:goal},behavior);
  }

  function scrollGridAxes(box, goals, behavior) {
    const zoom = scrollZoom(box);
    if (!(zoom > 0 && zoom < 1)) return box.scrollTo({...goals,behavior});
    // Aim one layout subpixel inside the cell. A float32 conversion at
    // its exact edge otherwise lands a whole scaled pixel short. Keep
    // the other axis fixed even when it has a fractional logical offset.
    const command = value => value + Math.sign(value) / (64 * zoom);
    box.scrollTo({
      top: command(goals.top ?? scrollGridOffset(box,box.scrollTop,true)),
      left: command(goals.left ?? scrollGridOffset(box,box.scrollLeft,true)),
      behavior,
    });
  }

  // Only predict a physical offset for a normal, non-snapping scroll axis.
  // In RTL, reversed flex and vertical writing modes even the sign may differ.
  function scrollDestination(container, dir, amount, carry) {
    const box = container || document.scrollingElement;
    if (!box) return null;
    const style = ownerWin(box).getComputedStyle(box);
    if (style.direction !== 'ltr' || style.writingMode !== 'horizontal-tb' ||
        style.flexDirection.endsWith('reverse') || style.scrollSnapType !== 'none') return null;
    const horizontal = dir === 'left' || dir === 'right';
    const start = horizontal ? box.scrollLeft : box.scrollTop;
    const end = Math.max(0, horizontal ? box.scrollWidth - box.clientWidth : box.scrollHeight - box.clientHeight);
    if (start < 0 || start > end) return null; // elastic overscroll
    const delta = dir === 'left' || dir === 'up' ? -amount : amount;
    // At zoom .5 the smallest step is two CSS pixels. Keep the unrounded
    // destination across consecutive moves rather than rounding every delta.
    const zoom = scrollZoom(box);
    const scaled = zoom > 0 && zoom < 1 && dir !== 'top' && dir !== 'bottom';
    const resume = scaled && carry && carry.node.deref() === box && carry.id === box.id && carry.zoom === zoom &&
      carry.x === box.scrollLeft && carry.y === box.scrollTop &&
      carry.scope === actionScope() && carry.record === recordIdentity(box) &&
      carry.width === box.scrollWidth-box.clientWidth && carry.height === box.scrollHeight-box.clientHeight;
    const origin = resume ? (horizontal ? carry.goalX : carry.goalY) : start;
    const goal = dir === 'top' ? 0 : dir === 'bottom' ? end : Math.min(end, Math.max(0, origin + delta));
    const aligned = scrollGridOffset(box, goal);
    const dest = { horizontal, start, goal: goal === start || aligned === scrollGridOffset(box, start, true)
      ? start : Math.min(end, aligned) };
    if (scaled) {
      dest.carry = {
        node:new WeakRef(box), id:box.id, zoom, scope:actionScope(), record:recordIdentity(box),
        width:box.scrollWidth-box.clientWidth, height:box.scrollHeight-box.clientHeight,
        goalX:horizontal ? goal : resume ? carry.goalX : box.scrollLeft,
        goalY:horizontal ? resume ? carry.goalY : box.scrollTop : goal,
      };
    }
    return dest;
  }

  function rememberScroll(box,dest) {
    const carry = dest?.carry;
    if (!carry) return;
    const x = box.scrollLeft, y = box.scrollTop;
    // Do not compensate later for a blocked or externally displaced stroke.
    if (Math.abs((dest.horizontal ? x : y)-dest.goal) <= 1) {
      state.scrollCarry = {...carry,x,y};
    }
  }

  // Drive predictable offsets from the display clock. Native smooth scrolling
  // can stop early, and a stalled compositor is indistinguishable from a page
  // taking over. Only write again if the last position is still ours.
  function animateScroll(track,box) {
    const {dest} = track;
    const axis = dest.horizontal ? 'left' : 'top';
    const position = () => dest.horizontal ? box.scrollLeft : box.scrollTop;
    const zoom = box.currentCSSZoom;
    const first = scrollGridOffset(box,dest.start,true);
    const span = Math.abs(dest.goal-first);
    const distance = span*(scrollZoom(box) || 1);
    const singleStep = span <= 1 || distance <= 1 + 2 ** -22;
    // Short strokes have fewer distinct positions. Scale both the planned
    // duration and the minimum sample count down with the painted distance.
    const root = Math.sqrt(distance);
    const duration = Math.min(205,28+root*5.2,4*root+distance*.25);
    // A long page handler may consume the whole duration. Limit how far
    // the animation clock can advance per paint, without extending the host deadline.
    const minSamples = Math.min(4.2,Math.max(2,root/2.8));
    const maxStep = Math.min(32,duration/minSamples);
    let lastTime = performance.now(), elapsed = 0;
    const lower = Math.min(first,dest.goal), upper = Math.max(first,dest.goal);
    let previous = dest.start, written = false;
    track.driven = true;
    function advance(time) {
      if (state.scrolling !== track) return;
      if (track.scope !== actionScope() || document.hidden || !box.isConnected || scrollContextChanged(track) ||
          box.currentCSSZoom !== zoom) return stopScroll('滚动过程中目标或页面已变化');
      const end = Math.max(0,dest.horizontal ? box.scrollWidth-box.clientWidth : box.scrollHeight-box.clientHeight);
      const current = position();
      if (current !== previous && !(previous > end && Math.abs(current-end)<=1)) {
        return stopScroll('页面已更改滚动位置，已停止滚动');
      }
      // Scroll listeners run before the next animation frame. Give the page
      // its final event before acknowledging the offset to a dependent step.
      if (written) {
        track.ended = true;
        track.wake?.();
        return;
      }
      elapsed += Math.min(maxStep,Math.max(0,time-lastTime));
      lastTime = Math.max(lastTime,time);
      const t = singleStep ? 1 : Math.min(1,elapsed/duration);
      const value = first+(dest.goal-first)*t*t*(3-2*t);
      // Rounding an intermediate value can overshoot the already aligned
      // endpoint by a grid cell. Keep the entire stroke inside its endpoints.
      const next = Math.min(end,t===1 ? dest.goal : Math.max(lower,Math.min(upper,scrollGridOffset(box,value))));
      if (next !== current) scrollToGrid(box,axis,next,'instant');
      previous = position();
      if (state.scrolling !== track) return;
      written = next===dest.goal || previous===dest.goal || (dest.goal>end && Math.abs(previous-end)<=1);
      track.frame = requestAnimationFrame(advance);
    }
    // No intermediate position exists for a single grid cell. Write now,
    // but still confirm after the page has handled its scroll event.
    if (singleStep) advance(lastTime);
    else track.frame = requestAnimationFrame(advance);
  }

  function stopScroll(reason) {
    const track = state.scrolling;
    if (!track) return;
    state.scrolling = null;
    track.listeners.abort();
    if (reason) state.lastScrollStop = {id:track.id, error:reason};
    // Cancelling the waiter alone leaves WebKit's compositor moving the page.
    if (track.driven) cancelAnimationFrame(track.frame);
    else for (const box of track.boxes) {
      if (box.isConnected) scrollToGrid(box,'top',scrollGridOffset(box,box.scrollTop,true),'instant');
    }
    track.wake?.();
  }

  // Watch only for explicit input. A layout change alone can generate
  // trusted pointer moves and scroll events without any user gesture.
  function listenForScrollTakeover(track) {
    const options = {capture:true, passive:true, signal:track.listeners.signal};
    const cancel = event => {
      if (!event.isTrusted || state.scrolling !== track) return;
      if (event.type === 'keydown' && !/^(Arrow(Down|Up|Left|Right)|Page(Down|Up)|Home|End| |Escape)$/.test(event.key)) return;
      stopScroll('用户已接管，已停止滚动');
    };
    // A hidden WebView can suspend the compositor indefinitely.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.scrolling === track) stopScroll('标签页已隐藏，已停止滚动');
    }, options);
    const documents = new Set([document, (track.target || track.container)?.ownerDocument]);
    for (const doc of documents) {
      if (!doc) continue;
      for (const name of ['wheel','pointerdown','touchstart','keydown']) doc.addEventListener(name,cancel,options);
    }
  }

  function scrollContextChanged(track) {
    const el = track.target || track.container;
    return el && (!visibleForWait(el) || !matchesIdentity(el,track.identity,inferRole(el)) ||
      !insideBoundary(el,track.boundary));
  }

  // Position in the scrollable content, independent of scroll offsets.
  // Only a reflow may justify re-centering a target after native motion.
  function scrollAnchor(track) {
    const rect = getViewportRect(track.target);
    let x = rect.left, y = rect.top;
    for (const box of track.boxes) {
      const r = getViewportRect(box);
      x += box.scrollLeft * (box.offsetWidth ? r.width / box.offsetWidth : 1);
      y += box.scrollTop * (box.offsetHeight ? r.height / box.offsetHeight : 1);
    }
    return {x,y};
  }

  function targetInScrollport(el) {
    return viewportReader()(el, getViewportRect(el), ownerWin(el).getComputedStyle(el));
  }

  function scrollTargetShifted(track) {
    if (!track.target || track.realigned || !track.moved) return false;
    const anchor = scrollAnchor(track);
    if (Math.abs(anchor.x-track.anchor.x) <= 1 && Math.abs(anchor.y-track.anchor.y) <= 1) return false;
    return !targetInScrollport(track.target);
  }

  function scrollBoxes(target, container) {
    if (!target) return [container || document.scrollingElement].filter(Boolean);
    const boxes = [];
    for (let el = target; el;) {
      el = el.assignedSlot || el.parentElement || el.getRootNode().host || ownerWin(el).frameElement;
      if (el && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) boxes.push(el);
    }
    return boxes;
  }

  function scrollSettled(track) {
    if (track.driven && !track.ended) return false;
    // scrollIntoView can move multiple ancestors while window.scrollY stays fixed.
    const rect = track.target && getViewportRect(track.target);
    const x = rect ? rect.left : track.container ? track.container.scrollLeft : window.scrollX;
    const y = rect ? rect.top : track.container ? track.container.scrollTop : window.scrollY;
    const now = performance.now();
    if (track.x !== x || track.y !== y) {
      track.moved = track.x !== undefined;
      Object.assign(track, { x, y, changed: now, stableSamples:0, sampled:now });
    } else if (now - track.sampled >= 8) {
      track.sampled = now;
      track.stableSamples++;
    }
    const dest = track.dest;
    if (dest) {
      // A resize or a shorter virtual list may make the original offset
      // unreachable. Never extend a gesture as an infinite feed grows.
      const box = track.container || document.scrollingElement;
      const end = dest.horizontal ? box.scrollWidth - box.clientWidth : box.scrollHeight - box.clientHeight;
      const goal = Math.min(dest.goal, Math.max(0, end));
      const gap = Math.abs((dest.horizontal ? x : y) - goal);
      track.clamped = goal !== dest.goal;
      // A busy compositor can pause before the first frame or partway
      // through a stroke. Only accept a quiet near-miss for pixel rounding
      // under zoom. An interrupted stroke times out without replay.
      return gap === 0 || (gap <= 1 && track.moved && (track.ended ||
        (track.stableSamples >= 3 && now - track.changed >= 50)));
    }
    // Snap points, RTL and scrollIntoView do not have a predicted offset.
    return track.ended || (track.stableSamples >= 3 && now - track.changed >= (track.moved ? 50 : 100));
  }

  // Virtual lists reuse a small pool of nodes. Only page-assigned, one-based
  // indices count. Never infer a record number from its text or DOM position.
  const indexedRows = '[role="row"][aria-rowindex],tr[aria-rowindex],' +
    '[role="option"][aria-posinset],[role="listitem"][aria-posinset],li[aria-posinset]';
  const rowOwners = '[role="grid"],[role="treegrid"],[role="table"],table,[role="listbox"],[role="list"],ul,ol';
  const rowBoundary = '[role="row"],tr,[role="option"],[role="listitem"],li';
  function indexOwner(box,row) {
    const owner = row.parentElement?.closest(rowOwners);
    return owner && box.contains(owner) ? owner : box;
  }

  function indexedRegionValid(guard) {
    const {row,region,box,owner,attr,index,scope,column} = guard;
    if (actionScope() !== scope || !box.isConnected || !box.contains(row) ||
        !matchesIdentity(box,guard.boxIdentity,inferRole(box)) || !insideBoundary(box,guard.outer) ||
        !matchesIdentity(row,guard.identity,inferRole(row)) || row.textContent !== guard.text ||
        row.getAttribute('aria-busy') === 'true' ||
        row.getAttribute(attr) !== String(index) || !row.matches(indexedRows) ||
        box.getAttribute('aria-busy') === 'true' || owner.getAttribute('aria-busy') === 'true' ||
        indexOwner(box,row) !== owner || !visibleForWait(row) || !targetInScrollport(row)) return false;
    const matches = box.querySelectorAll('[aria-rowindex="' + index + '"],[aria-posinset="' + index + '"]');
    for (const other of matches) if (other !== row && other.matches(indexedRows)) return false;
    if (column) {
      if (region.closest(rowBoundary) !== row || !region.matches(indexedCells) || region.textContent !== guard.cellText ||
          region.getAttribute('aria-colindex') !== String(column) || cellKey(region) !== guard.key ||
          region.getAttribute('aria-busy') === 'true' || !matchesIdentity(region,guard.cellIdentity,inferRole(region)) ||
          !visibleForWait(region) || !targetInScrollport(region)) return false;
      for (const other of row.querySelectorAll('[aria-colindex="' + column + '"]')) {
        if (other !== region && other.matches(indexedCells) && other.closest(rowBoundary) === row) return false;
      }
    }
    return true;
  }

  function finishIndexedScroll(track) {
    const guard = track.row;
    stopScroll();
    if (track.finalY !== track.container.scrollTop || track.finalX !== track.container.scrollLeft ||
        !indexedRegionValid(guard)) return {...changedTarget(),dispatched:true};
    // Keep these receipts independent of filtered snapshots, including the
    // post-action snapshot, but bound retention of virtualized subtrees.
    const refs = state.indexedRefs;
    if (refs.size >= 16) refs.delete(refs.keys().next().value);
    guard.ref = state.refPrefix + state.nextRef++;
    refs.set(guard.ref,guard);
    const text = cleanText(guard.region.innerText,160);
    return {...scrollMetrics(track.container), container:buildCssPath(track.container),
      rowIndex:guard.index, seekSteps:track.steps, ...(guard.column
        ? {columnIndex:guard.column,cellRef:guard.ref,cellText:text}
        : {rowRef:guard.ref,rowText:text})};
  }

  const cellBoundary = '[role="gridcell"],[role="cell"],[role="columnheader"],[role="rowheader"],td,th';
  const indexedCells = ':is(' + cellBoundary + ')[aria-colindex]';
  function cellKey(cell) {
    return JSON.stringify(['data-col-id','data-column-id','data-col','data-column','data-field','aria-label','aria-colspan','colspan']
      .map(name => cell.getAttribute(name)));
  }

  // Both axes share the same bounded interpolation. Only use real offsets
  // from the current window. A recycled window may lag a scroll by many frames.
  function seekOffset(axis,box,rect,first,last,target) {
    const {horizontal,rtl,index,count} = axis;
    const size = horizontal ? 'width' : 'height';
    const viewport = horizontal ? box.clientWidth : box.clientHeight;
    const extent = horizontal ? box.scrollWidth : box.scrollHeight;
    const offset = horizontal ? (rtl ? -box.scrollLeft : box.scrollLeft) : box.scrollTop;
    const scale = rect[size] / (horizontal ? box.offsetWidth : box.offsetHeight);
    const position = node => {
      const r = node.getBoundingClientRect();
      if (!horizontal) return offset + (r.top-rect.top)/scale - box.clientTop;
      if (!rtl) return offset + (r.left-rect.left)/scale - box.clientLeft;
      return offset + viewport + box.clientLeft - (r.right-rect.left)/scale;
    };
    let center;
    if (target) {
      if (!visibleForWait(target)) return {waiting:true};
      const start = position(target), length = target.getBoundingClientRect()[size]/scale;
      if (start < offset+viewport && start+length > offset) return {};
      center = start + length/2;
    } else {
      if (!first) return {error:'缺少可测量的行或列'};
      const range = first.n + ':' + last.n;
      if (range === axis.range) return {waiting:true};
      axis.range = range;
      if (index > first.n && index < last.n) return {error:'已加载范围内缺少指定的行或列'};
      const a = position(first.node), b = position(last.node);
      const pitch = last.n > first.n ? (b-a)/(last.n-first.n) : first.node.getBoundingClientRect()[size]/scale;
      if (!(pitch > 0)) return {error:'无法确定行距或列距'};
      const forward = index > last.n;
      const anchor = forward ? {n:last.n,y:b,pitch} : {n:first.n,y:a,pitch};
      if (forward) axis.low = anchor;
      else axis.high = anchor;
      const {low,high} = axis;
      const left = low || {n:1,y:0};
      const right = high || (count && {n:count+1,y:extent});
      const at = index+.5;
      // At a change of pitch, use the intersection of measured slopes.
      center = anchor.y + (at-anchor.n)*pitch;
      if (low && high && low.pitch !== high.pitch) {
        const bend = low.n + (high.y-low.y-(high.n-low.n)*high.pitch)/(low.pitch-high.pitch);
        if (bend > low.n && bend < high.n) {
          const side = at < bend ? low : high;
          center = side.y + (at-side.n)*side.pitch;
        }
      }
      if (right && (!axis.moved || center <= left.y || center >= right.y)) {
        center = left.y + (at-left.n)*(right.y-left.y)/(right.n-left.n);
      }
    }
    const goal = Math.max(0,Math.min(extent-viewport,center-viewport/2));
    if (!Number.isFinite(goal)) return {error:'行或列的位置无效'};
    return {goal:scrollGridOffset(box,rtl ? -goal : goal)};
  }

  function seekColumn(axis,box,rect,owner,row) {
    const size = owner.getAttribute('aria-colcount') ?? box.getAttribute('aria-colcount');
    if (size != null && size !== '-1') {
      const total = Number(size);
      if (!Number.isSafeInteger(total) || total < axis.index || (axis.count && axis.count !== total)) {
        return {error:'列号超出范围或总列数已变化'};
      }
      axis.count = total;
    }
    let target, first, last;
    for (const cell of row.querySelectorAll(indexedCells)) {
      if (cell.closest(rowBoundary) !== row) continue;
      const raw = cell.getAttribute('aria-colindex'), n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1 || String(n) !== raw ||
          (axis.count && n > axis.count)) return {error:'表格列号无效'};
      if (n === axis.index) {
        if (target) return {error:'表格中存在重复的目标列号'};
        target = cell;
      }
      // Frozen row headings stay mounted outside the virtual window.
      if (cell.matches('[role="rowheader"],th[scope="row"]') ||
          ownerWin(cell).getComputedStyle(cell).position === 'sticky') continue;
      if (!first || n < first.n) first = {n,node:cell};
      if (!last || n > last.n) last = {n,node:cell};
    }
    if (!first && !target) return axis.moved ? {waiting:true} : {error:'请指定带有 aria-colindex 的表格单元格'};
    if (target && targetInScrollport(target) && visibleForWait(target)) return {target};
    return {target,...seekOffset(axis,box,rect,first,last,target)};
  }

  function startIndexedScroll(track,index,column) {
    const box = track.container, style = ownerWin(box).getComputedStyle(box);
    const fail = reason => stopScroll(reason);
    track.driven = true;
    track.index = index;
    track.steps = 0;
    const height = box.clientHeight, width = box.clientWidth, zoom = scrollZoom(box);
    const vertical = {index}, horizontal = column && {index:column,horizontal:true,rtl:style.direction === 'rtl'};
    let expected = box.scrollTop, expectedX = box.scrollLeft, owner, attr, count;
    const next = () => { track.frame = requestAnimationFrame(advance); };
    function advance() {
      if (state.scrolling !== track) return;
      if (track.scope !== actionScope() || scrollContextChanged(track) ||
          height !== box.clientHeight || width !== box.clientWidth || expected !== box.scrollTop ||
          expectedX !== box.scrollLeft || zoom !== scrollZoom(box) || (column && horizontal.rtl !== (style.direction === 'rtl'))) {
        return fail('列表或滚动位置已变化，已停止定位');
      }
      if (box.getAttribute('aria-busy') === 'true' || owner?.getAttribute('aria-busy') === 'true') return next();
      const rows = box.querySelectorAll(indexedRows);
      if (!rows.length) return track.steps ? next() : fail('列表缺少可定位的 aria-rowindex 或 aria-posinset');
      // Avoid forcing layout for every descendant of a large static table.
      const rect = box.getBoundingClientRect();
      let target, first, last;
      for (const row of rows) {
        const key = row.matches('[role="row"],tr') ? 'aria-rowindex' : 'aria-posinset';
        const n = Number(row.getAttribute(key));
        const parent = indexOwner(box,row);
        const size = key === 'aria-rowindex'
          ? parent.getAttribute('aria-rowcount') ?? box.getAttribute('aria-rowcount')
          : row.getAttribute('aria-setsize');
        if (!Number.isSafeInteger(n) || n < 1 || String(n) !== row.getAttribute(key) ||
            (owner && (owner !== parent || attr !== key))) return fail('行号无效或存在多个列表，请缩小滚动容器范围');
        owner = parent;
        attr = key;
        if (size != null && size !== '-1') {
          const total = Number(size);
          if (!Number.isSafeInteger(total) || total < n || (count && total !== count)) return fail('列表总数或行号不一致');
          if (index > total) return fail('请求的行号超过列表总数');
          count = total;
        }
        if (n === index) {
          if (target) return fail('列表中存在重复的目标行号');
          target = row;
        }
        // A permanently mounted column header may be thousands of rows
        // away from the recycled body. It is addressable, but its position
        // cannot be used to estimate the rendered body's range or pitch.
        if (key === 'aria-rowindex' && (row.parentElement?.localName === 'thead' ||
            row.querySelector(':scope > [role="columnheader"],:scope > th[scope="col"]'))) continue;
        if (!first || n < first.n) first = {n,node:row};
        if (!last || n > last.n) last = {n,node:row};
      }
      if (owner.getAttribute('aria-busy') === 'true' || target?.getAttribute('aria-busy') === 'true') return next();
      if (column && attr !== 'aria-rowindex') return fail('按列定位需要带有 aria-rowindex 的表格行');
      if (!first && !target) return track.steps ? next() : fail('列表中缺少可测量的数据行');
      vertical.count = count;
      const y = seekOffset(vertical,box,rect,first,last,target);
      // Use a mounted row to estimate X while the requested row is still
      // absent. Only a cell from the actual target row can yield a receipt.
      const x = column ? seekColumn(horizontal,box,rect,owner,target || first.node) : {};
      if (y.error || x.error) return fail(y.error || x.error);
      if (y.waiting || x.waiting || x.target?.getAttribute('aria-busy') === 'true') {
        // If only one axis has rendered, its estimate hasn't been written.
        if (y.goal != null) vertical.range = null;
        if (x.goal != null) horizontal.range = null;
        return next();
      }
      if (y.goal == null && x.goal == null) {
        const region = column ? x.target : target;
        if (!target || !region || !targetInScrollport(region)) return fail('目标仍在可见区域外');
        track.row = {indexed:true, region, row:target, box, owner, attr, index, column, scope:track.scope,
          outer:track.boundary, boxIdentity:track.identity,
          spec:{selector:column ? cellBoundary + ',' + rowBoundary : rowBoundary},
          identity:actionIdentity(target,inferRole(target)), text:target.textContent,
          ...(column && {key:cellKey(region),cellText:region.textContent,cellIdentity:actionIdentity(region,inferRole(region))})};
        track.finalY = box.scrollTop;
        track.finalX = box.scrollLeft;
        track.ended = true;
        track.wake?.();
        return;
      }
      if (track.steps >= 16) return fail('无法在限定步数内确认目标');
      const goals = {};
      if (y.goal != null) { goals.top = y.goal; vertical.moved = true; }
      if (x.goal != null) { goals.left = x.goal; horizontal.moved = true; }
      scrollGridAxes(box,goals,'instant');
      if (box.scrollTop === expected && box.scrollLeft === expectedX) return fail('已到达滚动边界，仍未找到可见目标');
      expected = box.scrollTop;
      expectedX = box.scrollLeft;
      track.steps++;
      next();
    }
    if (!height || !width || !targetInScrollport(box) || style.scrollSnapType !== 'none' ||
        !(['auto','scroll','overlay'].includes(style.overflowY) ||
          (column && ['auto','scroll','overlay'].includes(style.overflowX))) ||
        (column && style.writingMode !== 'horizontal-tb')) fail('请指定可见的滚动列表，暂不支持吸附滚动或纵向排版');
    else advance();
    return scrollProgress({scrollId:track.id,scrollScope:track.scope});
  }

  function scrollProgress({ scrollId, scrollScope } = {}) {
    const track = state.scrolling;
    if (scrollScope != null && scrollScope !== actionScope()) return changedPage();
    if (scrollId != null && track?.id !== scrollId) {
      if (state.lastScrollStop?.id === scrollId) {
        return {ok:false, dispatched:true, stopBatch:true, error:state.lastScrollStop.error};
      }
      return { ok: false, dispatched: true, stopBatch:true, error: '滚动任务已取消或被替换' };
    }
    if (!track || scrollContextChanged(track)) {
      stopScroll();
      return { ok:false, dispatched:true, stopBatch:true, error:'滚动目标已隐藏、移除或切换记录' };
    }
    const pending = () => ({ok:true,scrolling:true,scrollId:track.id,scrollScope:track.scope});
    if (track.index) return track.ended ? finishIndexedScroll(track) : pending();
    const settled = scrollSettled(track);
    if (scrollTargetShifted(track)) {
      // Re-aim once, as soon as the same target shifts. Do not spend an
      // entire animation traveling to a location already known to be stale.
      track.realigned = true;
      track.changed = performance.now();
      track.stableSamples = 0;
      track.moved = false;
      track.target.scrollIntoView({block:'center',inline:'center',behavior:'smooth'});
      return pending();
    }
    if (!settled) {
      if (!track.driven || !track.ended) return pending();
      stopScroll();
      return {ok:false,dispatched:true,stopBatch:true,error:'未确认最终滚动位置，已停止后续操作'};
    }
    if (track.target && !targetInScrollport(track.target)) {
      stopScroll();
      return {ok:false,dispatched:true,stopBatch:true,error:'滚动后目标仍在可见区域外'};
    }
    const result = scrollMetrics(track.container);
    if (!track.clamped) rememberScroll(track.container,track.dest);
    // Prevent the compositor continuing toward a now-unreachable offset
    // and generating scroll events after the next action has begun.
    if (track.clamped) stopScroll();
    else {
      state.scrolling = null;
      track.listeners.abort();
    }
    if (track.container) result.container = buildCssPath(track.container);
    if (track.target) fx.highlight(track.target);
    return result;
  }

  function scroll(opts = {}) {
    const indexed = Object.hasOwn(opts,'index');
    if (Object.hasOwn(opts,'column') && (!indexed || !Number.isSafeInteger(opts.column) || opts.column < 1)) {
      return {ok:false,stopBatch:true,stopRetry:true,error:'按列定位需要同时指定行号和从 1 开始的正整数列号'};
    }
    if (indexed && (!Number.isSafeInteger(opts.index) || opts.index < 1 || !opts.container ||
        opts.strict === false || opts.smooth || opts.target != null || opts.amount != null || opts.direction != null)) {
      return {ok:false,stopBatch:true,stopRetry:true,error:'按行定位需要唯一容器和正整数行号，请勿同时指定方向、距离、目标或平滑滚动'};
    }
    const carry = state.scrollCarry;
    state.scrollCarry = null;
    // Hidden WKWebViews can suspend animations indefinitely.
    const behavior = opts.smooth === true && !document.hidden &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant';
    const found = opts.target ? actionTarget(opts) : opts.container
      ? actionTarget({...opts, target:opts.container, strict:indexed || opts.strict},opts) : null;
    if (indexed && (found?.ok === false || !found?.el || !visibleForWait(found.el))) {
      return {ok:false,stopBatch:true,stopRetry:true,error:found?.error || '未找到可见的滚动容器'};
    }
    if (found?.ok === false) return found;
    if (!found && (opts.within != null || opts.also != null)) return {ok:false,error:'限定区域时请指定滚动目标或容器'};
    const target = opts.target ? found.el : null;
    if (opts.target && !target) return { ok: false, notFound: true, error: '未找到滚动目标元素: ' + opts.target };
    const container = target ? null : opts.container ? found.el : findBestScrollContainer();
    if (!target && opts.container && !container) {
      return { ok: false, notFound: true, error: '未找到滚动容器: ' + opts.container };
    }
    const el = target || container;
    if (el && !acceptRetryTarget(opts,el)) return changedTarget();
    if (el && !visibleForWait(el)) return {ok:false,notFound:true,error:'滚动目标或容器不可见'};
    stopScroll();
    if (indexed || behavior === 'smooth') {
      const id = state.nextScroll = (state.nextScroll || 0) + 1;
      const track = state.scrolling = { id, target, container, boxes:scrollBoxes(target,container),
        scope:actionScope(), boundary:found?.boundary, listeners:new AbortController(),
        identity:el && actionIdentity(el,inferRole(el)) };
      if (target) track.anchor = scrollAnchor(track);
      scrollSettled(track);
      listenForScrollTakeover(track);
      if (indexed) return startIndexedScroll(track,opts.index,opts.column);
    }
    if (target) {
      target.scrollIntoView({ block: 'center', inline: 'center', behavior });
      if (behavior === 'instant') fx.highlight(target);
    } else {
      const dir = String(opts.direction || 'down').toLowerCase();
      const labels = { up: '向上', top: '顶部', bottom: '底部', left: '向左', right: '向右' };
      const scroller = container || window;
      const amount = Number.isFinite(opts.amount) && opts.amount > 0
        ? opts.amount
        : Math.round((container ? container.clientHeight : innerHeight) * 0.75);
      const box = container || document.scrollingElement;
      // At reduced zoom a relative scroll can truncate the other axis. At
      // enlarged zoom WebKit can lose relative deltas between render frames.
      const zoom = container && scrollZoom(container);
      const dest = state.scrolling || (zoom && zoom !== 1)
        ? scrollDestination(container, dir, amount, carry) : null;
      if (state.scrolling) {
        state.scrolling.dest = dest;
        // Unchanged positions never emit scrollend. No timers or frames needed.
        if (dest && dest.start === dest.goal) return scrollProgress();
      }
      // Keep page-provided scroll methods, snapping, and scrollIntoView on
      // their own motion path. Never feed a custom scroller a series of writes.
      if (dest && state.scrolling && window.__wiseProbe?.canDriveScroll?.(scroller) &&
          (scroller === box || window.__wiseProbe.canDriveScroll(box))) {
        animateScroll(state.scrolling,box);
      } else if (dest && container) {
        if (dest.start !== dest.goal) scrollToGrid(container,dest.horizontal ? 'left' : 'top',dest.goal,behavior);
        if (!state.scrolling) rememberScroll(container,dest);
      } else if (dest) scroller.scrollTo({[dest.horizontal ? 'left' : 'top']:dest.goal,behavior});
      else if (dir === 'top') scroller.scrollTo({ top: 0, behavior });
      else if (dir === 'bottom') scroller.scrollTo({ top: (container || document.documentElement).scrollHeight, behavior });
      else if (dir === 'up') scroller.scrollBy({ top: -amount, behavior });
      else if (dir === 'left') scroller.scrollBy({ left: -amount, behavior });
      else if (dir === 'right') scroller.scrollBy({ left: amount, behavior });
      else scroller.scrollBy({ top: amount, behavior });
      fx.highlight(null, innerWidth / 2, innerHeight / 2, false, '滚动 · ' + (labels[dir] || '向下') + ' ' + amount + 'px');
    }
    if (state.scrolling) return scrollProgress();
    const result = scrollMetrics(container);
    if (container) result.container = buildCssPath(container);
    return result;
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

  // Wake the host on a DOM/lifecycle signal. This promise never executes the
  // action. The host still owns the deadline, cancellation and dispatch.
  function waitForSignal({ ms, target, within, also, strict, text, hidden = false, action, geometry, retryScope, scroll, scrollId, scrollScope, drag, dragId, awaitingLoad, awaitingViewport, hoverId, url, load, conditionId, waitScope, scopeOnly, actionable }) {
    state.wake?.();
    return new Promise(resolve => {
      const listeners = new AbortController();
      let timer, cancelSample, observer, pendingCheck;
      function wake() {
        if (state.wake !== wake) return;
        state.wake = null;
        if (state.condition?.notify === settled) state.condition.notify = null;
        observer?.disconnect();
        cancelSample?.();
        listeners.abort();
        clearTimeout(timer);
        clearTimeout(pendingCheck);
        resolve(true);
      }
      state.wake = wake;
      timer = setTimeout(wake, ms);
      // Never evaluate a predicate in the notification callback. The host
      // revalidates cancellation and scope before every invocation. A pending
      // Promise needs no layout probes. False values wait for fresh input.
      function settled(done) {
        if (state.wake !== wake) return;
        if (done) return wake();
        const earliest = performance.now() + 5;
        observer = new MutationObserver(() => {
          if (pendingCheck !== undefined) return;
          const delay = earliest - performance.now();
          if (delay <= 0) wake();
          else pendingCheck = setTimeout(wake, delay);
        });
        observer.observe(document, {subtree:true, childList:true, attributes:true, characterData:true});
        cancelSample = afterLayout(wake);
      }
      if (waitScope != null && !checkScope(waitScope).ok) return wake();
      if (scopeOnly) return;
      if (hoverId != null) {
        const sample = () => {
          if (hoverRead?.id !== hoverId || ['ready','stale'].includes(hoverStatus(hoverRead))) return wake();
          cancelSample = afterLayout(sample);
        };
        sample();
        return;
      }
      if (awaitingViewport) {
        const pins = retryTargets.get(retryScope);
        let previous;
        const sample = () => {
          if (retryScope && !checkScope(retryScope).ok) return wake();
          const geometry = [innerWidth,innerHeight,devicePixelRatio];
          for (const key of ['from','to']) {
            const el = pins?.[key]?.node.deref();
            if (!el?.isConnected) continue;
            const {left,top,width,height} = getViewportRect(el);
            geometry.push(left,top,width,height);
          }
          const current = geometry.join(',');
          if (!window.__wiseProbe?.viewportChanging?.(current === previous)) return wake();
          previous = current;
          cancelSample = afterLayout(sample);
        };
        sample();
        return;
      }
      if (conditionId != null) {
        const job = state.condition;
        if (job?.id === conditionId && job.pending) job.notify = settled;
        else settled(job?.id === conditionId && job.done);
        return;
      }
      if (url || load) {
        // The early history hook also wakes pushState/replaceState without
        // a hashchange. Subscribe before checking so a fast route isn't lost.
        for (const event of ['load','pageshow','popstate','hashchange','pagehide']) {
          window.addEventListener(event, wake, {once:true, signal:listeners.signal});
        }
        if (checkWait({url,load,negate:hidden}).done) wake();
        return;
      }
      if (awaitingLoad) {
        const doc = actionTarget({target,within,also,strict}).el?.ownerDocument;
        if (!doc?.defaultView || doc.readyState === 'complete') return wake();
        doc.defaultView.addEventListener('load', wake, {once:true, signal:listeners.signal});
        return;
      }
      if (dragId != null || drag) {
        const job = state.dragging;
        if (!job || (dragId != null && job.id !== dragId) || job.ready) return wake();
        job.wake = wake;
        return;
      }
      if (scroll) {
        const track = state.scrolling;
        if (!track || (scrollId != null && track.id !== scrollId) ||
            (scrollScope != null && scrollScope !== actionScope())) return wake();
        track.wake = wake;
        if (track.driven) {
          if (track.ended) wake();
          return;
        }
        // An unrelated child scroll must never end a multi-ancestor scrollIntoView.
        if (!track.target) {
          const scroller = track.container || document;
          scroller.addEventListener('scrollend', event => {
            if (event.target !== scroller || !event.isTrusted) return;
            scrollSettled(track);
            // A queued scrollend from a previous gesture must not acknowledge
            // the first frame of this one. Keep sampling if it has farther to go.
            if (track.moved && (!track.dest || Math.abs((track.dest.horizontal ? track.x : track.y) - track.dest.goal) <= 1)) {
              track.ended = true;
              wake();
            }
          }, { passive: true, signal: listeners.signal });
        }
        function sample() {
          if (track !== state.scrolling || scrollContextChanged(track) ||
              scrollSettled(track) || scrollTargetShifted(track)) return wake();
          cancelSample = afterLayout(sample);
        }
        sample();
        return;
      }
      // Do not round-trip to the host for unrelated dashboard ticks. Probe
      // the first change immediately and bound the rate during mutation bursts.
      const probeHit = geometry && (action === 'click' || action === 'hover');
      let nextCheck = 0, rootsDirty = false;
      function checkTarget() {
        pendingCheck = undefined;
        if (state.wake !== wake) return;
        if (action) {
          if (retryScope && !checkScope(retryScope).ok) return wake();
          const { el, ambiguous } = actionTarget({ target, within, also, strict });
          // Pin a newly mounted but still disabled control on the next attempt.
          if (el && retryScope && !retryTargets.has(retryScope)) return wake();
          if (ambiguous || (el && (probeHit
              ? pointerPoint(el, { target }, true).ok
              : !unavailable(el, target, action === 'fill')))) wake();
        } else {
          if (rootsDirty) {
            rootsDirty = false;
            roots = signalRoots();
            for (const root of roots) observe(root);
          }
          const check = checkWait({target,text,within,also,strict,negate:hidden,waitScope,
            state:actionable ? 'actionable' : undefined}, roots);
          if (check.done || check.invalid || check.ok === false || check.needsPin) wake();
          else if (check.watchLayout && !cancelSample) {
            // No mutation is posted for CSSOM edits or compositor effects.
            // Sample only while a matching node is waiting on layout.
            cancelSample = afterLayout(() => { cancelSample = undefined; changed(); });
          }
        }
      }
      function changed() {
        if (geometry && !probeHit) return wake();
        if (pendingCheck !== undefined) return;
        const now = performance.now();
        if (now >= nextCheck) {
          nextCheck = now + 5;
          checkTarget();
        } else {
          pendingCheck = setTimeout(() => {
            nextCheck = performance.now() + 5;
            checkTarget();
          }, nextCheck - now);
        }
      }
      observer = new MutationObserver(records => {
        if (!action && !geometry && !rootsDirty && records.some(r => r.type === 'childList' &&
            [...r.addedNodes, ...r.removedNodes].some(node => node.nodeType === 1))) {
          rootsDirty = true;
        }
        changed();
      });
      const events = ['load', 'animationend', 'transitionend', 'scrollend', 'pageshow', 'hashchange', 'popstate'];
      // A pinned row can have a deep shadow/iframe tree. Discover roots
      // within that row only. Keep a document listener for external masks
      // and moves. Full region uniqueness is checked by the host probe.
      function signalRoots() {
        const region = retryTargets.get(waitScope)?.region?.node.deref();
        return region ? [document,...queryRoots({boundary:region})] : queryRoots();
      }
      let roots = signalRoots();
      const observed = new WeakSet();
      function observe(root) {
        if (observed.has(root)) return;
        observed.add(root);
        observer.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
        for (const event of events) {
          root.addEventListener(event, probeHit ? changed : wake, { capture: true, passive: true, signal: listeners.signal });
        }
      }
      for (const root of roots) observe(root);
      // Recheck after subscribing to close the gap between the first IPC
      // and WebKit starting this async function. No focus, scroll or input.
      if (probeHit) {
        // CSSOM edits and Web Animations can uncover a control without
        // posting any DOM mutation. Check at paint cadence, without scrolling.
        function sampleHit() {
          if (state.wake !== wake) return;
          changed();
          if (state.wake === wake) cancelSample = afterLayout(sampleHit);
        }
        sampleHit();
      } else if (!geometry) checkTarget();
    });
  }

  function visibleForWait(el) {
    for (let node = el; node;) {
      if (!isVisible(node) || !node.isConnected) return false;
      if (node.checkVisibility) {
        if (!node.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
      } else {
        for (let p = node; p; p = p.assignedSlot || p.parentElement || p.getRootNode().host) {
          if (ownerWin(p).getComputedStyle(p).opacity === '0') return false;
        }
      }
      const win = ownerWin(node);
      if (win === window) return true;
      node = win.frameElement;
    }
    return false;
  }

  // innerText can include transparent content and misses text in subdocuments.
  // Inspect text boxes only when the root contains a possible match. Never
  // concatenate strings across documents or include automation overlays.
  function waitText(text, roots, result, guard) {
    const needle = String(text).toLowerCase().replace(/\s+/g,' ').trim();
    if (!needle) return false;
    // Only a suffix that is also a prefix can continue in the next inline
    // text node. Avoid resolving layout for thousands of irrelevant rows.
    function suffix(data) {
      let start = Math.max(0, data.length - needle.length + 1);
      while ((start = data.indexOf(needle[0], start)) !== -1) {
        const end = data.slice(start);
        if (needle.startsWith(end)) return end;
        start++;
      }
      return '';
    }
    function block(node) {
      for (let el = node; el; el = el.parentElement) {
        const display = ownerWin(el).getComputedStyle(el).display;
        if (display !== 'inline' && display !== 'contents') return el;
      }
      return null;
    }
    for (const root of roots || queryRoots()) {
      const doc = root.ownerDocument || root;
      const body = root === doc ? doc.body : root;
      if (!body) continue;
      if (doc !== document && !visibleForWait(doc.defaultView?.frameElement)) {
        result.watchLayout = true;
        continue;
      }
      // Native button captions are painted from value, with no DOM text
      // node. Never read user-editable, password or hidden input values.
      for (const button of body.querySelectorAll('input[type="button"],input[type="submit"],input[type="reset"]')) {
        if (!button.value.toLowerCase().replace(/\s+/g,' ').includes(needle)) continue;
        result.watchLayout = true;
        if ((!guard || belongsToRegion(button,guard)) && visibleForWait(button)) return true;
      }
      if (!body.textContent?.toLowerCase().includes(needle[0])) continue;
      const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const range = doc.createRange();
      let tail = '', previousBlock;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        let data = node.data.toLowerCase();
        if (!tail && !data.includes(needle[0])) continue;
        data = data.replace(/\s+/g,' ');
        if (!tail && !data.includes(needle) && !suffix(data)) continue;
        const parent = node.parentElement || root.host;
        if (!parent || parent.closest('script,style,noscript,template')) continue;
        if (guard && !belongsToRegion(parent,guard)) { tail = ''; continue; }
        result.watchLayout = true;
        range.selectNodeContents(node);
        if (!Array.from(range.getClientRects()).some(r => r.width && r.height)) continue;
        const style = ownerWin(parent).getComputedStyle(parent);
        if (style.visibility !== 'visible') continue;
        let transparent = false;
        for (let p = parent; p; p = p.assignedSlot || p.parentElement || p.getRootNode().host) {
          if (ownerWin(p).getComputedStyle(p).opacity === '0') { transparent = true; break; }
        }
        if (transparent) continue;
        const separator = tail && previousBlock !== block(parent) ? ' ' : '';
        const joined = (tail + separator + data).replace(/\s+/g,' ');
        if (joined.includes(needle)) return true;
        tail = suffix(joined);
        if (tail) previousBlock = block(parent);
      }
    }
    return false;
  }

  // Hold only the receipt, never a promise or its resolved page data. A
  // timed-out predicate must not complete the next command or run in parallel
  // with another poll of the same condition.
  function waitCondition(expr, id) {
    const previous = state.condition;
    if (previous?.id === id) {
      if (previous.pending) return {done:false,pending:true};
      if (previous.done) { state.condition = null; return {done:true}; }
    }
    state.condition = null;
    let evaluate;
    try { evaluate = new Function('return (' + expr + ')'); }
    catch (_) { return {done:false,invalid:'等待表达式无效'}; }
    try {
      let value = evaluate();
      if (typeof value === 'function') value = value();
      if (typeof value?.then !== 'function') return {done:Boolean(value)};
      const job = state.condition = {id,pending:true,done:false};
      const finish = result => {
        if (state.condition !== job) return;
        job.pending = false;
        job.done = Boolean(result);
        job.notify?.(job.done);
      };
      Promise.resolve(value).then(finish, () => finish(false));
      return {done:false,pending:true};
    } catch (_) { return {done:false}; }
  }

  function checkWait(opts = {}, roots) {
    const scope = opts.waitScope;
    if (scope == null) return probeWait(opts, roots);
    const check = checkScope(scope);
    if (!check.ok) return check;
    const current = actionScope();
    const result = probeWait(opts, roots);
    // A synchronous predicate can itself navigate before returning true.
    return current === actionScope() ? result : changedPage();
  }

  function probeWait(opts, roots) {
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
        // Wake close to the first possible completion of either idle policy.
        nextCheckMs: Math.min(
          complete && inflight === 0 ? settleMs - Math.min(netIdleMs, domIdleMs) : Infinity,
          interactiveUsable && inflight <= 2 ? Math.max(1200 - elapsedMs, settleMs - domIdleMs) : Infinity
        ),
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
      return waitCondition(expr, opts.conditionId ?? expr);
    }
    const wantHidden = opts.state === 'hidden' || opts.negate === true;
    if (opts.url) {
      const matched = location.href.toLowerCase().includes(String(opts.url).toLowerCase());
      return { done: wantHidden ? !matched : matched, url: location.href };
    }
    if (!opts.target && !opts.text) return {done:true};
    return probeDomWait(opts, roots, wantHidden);
  }

  // Resolve the same record as a subsequent action. A missing region is
  // pending even for "hidden": the row may still be loading. Only the host
  // probe may allocate a pin, never a mutation or animation-frame callback.
  function probeDomWait(opts, roots, hidden) {
    const {within, also, waitScope} = opts;
    const actionable = opts.state === 'actionable';
    const scoped = within != null || also != null;
    const strict = opts.strict ?? actionable;
    const current = scoped || actionable ? actionScope() : null;
    const pins = retryTargets.get(waitScope);
    const saved = pins?.region;
    let scope;
    if (roots && saved) {
      // The signal is just a hint. Reuse the checked row for fast local
      // probes. The host rechecks uniqueness before reporting success.
      const boundary = saved.node.deref();
      if (!boundary?.isConnected) return changedTarget();
      scope = {boundary,strict,guard:saved.spec && {region:boundary,spec:saved.spec,
        record:saved.identity.record,anchor:saved.anchor.deref(),second:saved.second?.deref()}};
    } else {
      scope = scoped ? resolveBoundary(within,strict,also) : {strict};
      if (scope.ok === false) {
        if (!scope.notFound) return {...scope,stopBatch:true};
        if (saved || parseRefToken(within)) return changedTarget();
        return {done:false,retryScope:current};
      }
      if (saved && saved.node.deref() !== scope.boundary) return changedTarget();
    }
    const {boundary,guard} = scope;
    const localRoots = () => boundary ? queryRoots(scope) : roots || queryRoots();
    function finish(done,watchLayout,el) {
      if (!current) return {done,watchLayout};
      if (current !== actionScope()) return changedPage();
      if (el && pins?.target && !sameRetryTarget(el,pins.target)) return changedTarget();
      if (done) {
        if (!roots && pins) retryTargets.delete(waitScope);
        if (!roots && opts.waitBinding) {
          // Store only the confirmed region and, when the next action uses
          // the exact same locator, its node before any click promotion.
          const receipt = opts.waitBinding === 'receipt';
          const observed = opts.waitBinding === 'target' || (receipt && !hidden) ? el : null;
          const attempt = {region:boundary,guard,observed};
          const token = pinRetryTargets(current,current,attempt,receipt);
          if (!receipt) return {done:true,retryScope:token};
          if (!attempt.pins) return changedTarget();
          waitSelectors.set(attempt.pins,{within,also,target:observed ? opts.target : null});
          return {done:true,waitToken:token};
        }
        return {done:true};
      }
      const region = !saved && boundary;
      const target = actionable && el && !pins?.target && el;
      if (roots) return {done:false,watchLayout,needsPin:!!(region || target)};
      return {done:false,watchLayout,
        retryScope:pinRetryTargets(current,waitScope ?? current,{pins,region,target,guard})};
    }
    if (opts.text) {
      const result = {watchLayout:false};
      const visible = waitText(opts.text,localRoots(),result,guard);
      return finish(hidden !== visible,result.watchLayout);
    }
    const target = String(opts.target).trim();
    const ref = parseRefToken(target);
    if (ref || /^(role|text|aria|label|placeholder)[=:]/i.test(target) || actionable) {
      scope.waitVisible = !actionable;
      const el = resolveTarget(target,scope);
      if (scope.invalidSelector) return {done:false,invalid:'等待目标不是有效的 CSS 选择器'};
      if (scope.ambiguous) {
        const suggestions = scoped ? [] : controlSuggestions(target,scope.tied);
        return {ok:false,ambiguous:true,stopBatch:true,suggestions,error:'等待目标不唯一，请限定区域或指定 @eN'};
      }
      if (ref && (scoped || actionable) && (!el || !insideBoundary(el,guard || boundary))) return changedTarget();
      const pointTarget = el && actionable && visibleForWait(el) && clickableAncestor(el,guard || boundary);
      const ready = actionable ? !!pointTarget && pointerPoint(pointTarget,{target},true).ok : !!el && visibleForWait(el);
      return finish(hidden !== ready,!!el || !ref,el);
    }
    const css = target.replace(/^css=/i,'');
    let watchLayout = false, count = 0, first;
    function visibleIn(root) {
      for (const node of root.querySelectorAll(css)) {
        if (guard && !belongsToRegion(node,guard)) continue;
        watchLayout = true;
        if (!visibleForWait(node)) continue;
        first ||= node;
        if (++count > 1 || !strict) return true;
      }
      return false;
    }
    try {
      if (boundary) localRoots().some(visibleIn);
      else if (!visibleIn(document)) localRoots().some(root => root !== document && visibleIn(root));
      if (count > 1) return {ok:false,ambiguous:true,stopBatch:true,error:'多个可见元素匹配等待目标，请限定区域'};
      return finish(hidden !== (count > 0),watchLayout,first);
    } catch (_) { return {done:false, invalid:'等待目标不是有效的 CSS 选择器'}; }
  }

  function find(opts = {}) {
    const query = String(opts.query || opts.text || '').trim().toLowerCase();
    const wantRole = String(opts.role || '').trim().toLowerCase();
    const wantTag = String(opts.tag || '').trim().toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
    const scope = resolveBoundary(opts.within, true, opts.also);
    if (scope.ok === false) return scope;
    const all = wantRole ? roleCandidates(wantRole, scope) : readElements(scope.boundary || document.body, Infinity);
    const visiblePart = opts.viewport ? viewportReader() : null;
    const matches = [];
    const readName = nameReader();
    const context = opts.context && opts.within == null ? contextReader() : null;

    for (const el of all) {
      if (matches.length >= limit) break;
      if (el === scope.boundary || (scope.guard && !belongsToRegion(el,scope.guard))) continue;
      const role = inferRole(el);
      const tag = el.tagName.toLowerCase();
      if (wantRole && role !== wantRole) continue;
      if (wantTag && tag !== wantTag) continue;
      const name = readName(el);
      if (query) {
        const hay = (name + ' ' + role + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('href') || '')).toLowerCase();
        if (!hay.includes(query)) continue;
      }
      const raw = el.getBoundingClientRect();
      const style = ownerWin(el).getComputedStyle(el);
      if (!isVisible(el, style, raw)) continue;
      const rect = getViewportRect(el, raw);
      const r = visiblePart ? visiblePart(el, rect, style) : rect;
      if (!r) continue;
      const choice = context && matches.length < 20 && isNativeInteractive(el) ? context(el) : null;
      const ref = rememberRef(el, role, name, name, scope.guard || choice?.guard);
      matches.push({
        ref,
        ...(choice ? {context:choice.context} : {}),
        role,
        tag,
        name,
        interactive: isInteractive(el, style, raw),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      });
    }
    return { ok: true, count: matches.length, matches };
  }

  // A gesture has a single owner and a single release. WebKit samples the
  // trajectory locally. Only the host may commit a drop after checking cancel.
  // A placement is complete when the same two records are neighbours,
  // even if the widget commits its DOM change after mouseup.
  function placementCheck(list,from,to,placement) {
    const origin = actionScope();
    function pin(el) {
      const identity = actionIdentity(el,inferRole(el));
      const owner = formOwner(el);
      // A virtual slot may keep its DOM id and test id while switching rows.
      // Compare the full text, including differences beyond snapshot truncation.
      const text = identity.record ? null : el.textContent;
      return () => el.isConnected && el.parentElement === list && formOwner(el) === owner &&
        matchesIdentity(el,identity,inferRole(el)) && (text === null || el.textContent === text);
    }
    const sameSource = pin(from), sameTarget = pin(to);
    return () => {
      if (origin !== actionScope() || !sameSource() || !sameTarget()) return 'changed';
      if (placement === 'before') return from.nextElementSibling === to ? 'ready' : 'waiting';
      if (placement === 'after') return to.nextElementSibling === from ? 'ready' : 'waiting';
      if (from.nextElementSibling !== to && to.nextElementSibling !== from) return 'waiting';
      // Horizontal order can be reversed by RTL or flex-direction.
      const animation = movingBoxAnimation(from) || movingBoxAnimation(to);
      if (animation) return {animation};
      const a = getViewportRect(from), b = getViewportRect(to);
      if (!a.width || !b.width || a.bottom <= b.top || b.bottom <= a.top) return 'waiting';
      return (placement === 'left' ? a.right <= b.left+.5 : b.right <= a.left+.5) ? 'ready' : 'waiting';
    };
  }

  function watchMotion(finished, weakJob) {
    // An infinite animation must not retain the drag after its deadline.
    const resume = () => weakJob.deref()?.checkMotion?.();
    finished.then(resume,resume);
  }

  function drag(opts = {}) {
    if (state.dragging) return { ok: false, error: '上一次拖拽尚未结束' };
    const placement = opts.placement;
    if (opts.aimOnly != null && typeof opts.aimOnly !== 'boolean') return {ok:false,error:'aimOnly 必须为布尔值'};
    if (opts.aimOnly && !placement) return {ok:false,error:'仅定位放置点需要指定排序方向'};
    if (placement != null && (!['before','after','left','right'].includes(placement) ||
        !opts.from || !opts.to || opts.x2 != null || opts.y2 != null || (opts.mode && opts.mode !== 'pointer'))) {
      return {ok:false,error:'列表排序需要起点、终点和有效的放置位置'};
    }
    const pointer = opts.mode === 'pointer' || placement != null;
    if (opts.mode != null && opts.mode !== 'pointer' && opts.mode !== 'drag') return {ok:false,error:'拖拽模式应为 drag 或 pointer'};
    if (pointer && opts.to && (opts.dx != null || opts.dy != null)) return {ok:false,error:'请指定目标或相对位移，不能同时指定'};
    for (const key of ['x1','y1','x2','y2','dx','dy','steps','durationMs']) {
      if (opts[key] != null && !Number.isFinite(opts[key])) return { ok: false, error: '拖拽参数无效: ' + key };
    }
    if ((!opts.from && (opts.x1 == null || opts.y1 == null)) ||
        (!opts.to && opts.dx == null && opts.dy == null && (opts.x2 == null || opts.y2 == null)) ||
        (opts.durationMs != null && (opts.durationMs < 0 || opts.durationMs > 3000)) ||
        (opts.steps != null && (!Number.isInteger(opts.steps) || opts.steps < 2 || opts.steps > 180))) {
      return { ok: false, error: '请指定有效的拖拽起点、终点、步数和时长' };
    }
    const source = opts.from && actionTarget({ target: opts.from });
    const destination = opts.to && actionTarget({ target: opts.to });
    if (source?.ok === false) return source;
    if (destination?.ok === false) return destination;
    const from = source?.el, to = destination?.el;
    if ((from && !acceptRetryTarget(opts,from,'from')) ||
        (to && !acceptRetryTarget(opts,to,'to'))) return changedTarget();
    if ((opts.from && !from) || (opts.to && !to)) {
      return { ok: false, notFound: true, error: '未找到拖拽目标: ' + (!from && opts.from || opts.to) };
    }
    // Re-measure both endpoints before pressing. A relative drag must not
    // start at a provisional zoom and finish at another, or replay a press.
    if (attempts.has(opts) && window.__wiseProbe?.viewportChanging?.()) {
      return {ok:false,notFound:true,awaitingViewport:true,error:'视口仍在调整，尚未按下鼠标'};
    }
    const accepts = (el, hit) => hit.el && !hit.crossOrigin && (hit.el === el || el.contains(hit.el));
    const endpoint = (el, target, x, y) => {
      if (el) {
        const point = pointerPoint(el, { target });
        if (!point.ok) return point;
        x ??= point.x;
        y ??= point.y;
      }
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
        return { ok: false, error: '拖拽坐标超出当前视口' };
      }
      const hit = hitAt(x, y, el);
      el ||= hit.el;
      if (!el || el.tagName === 'IFRAME' || !accepts(el, hit)) {
        return { ok: false, notFound: true, error: '拖拽端点被遮挡或位于跨域框架内' };
      }
      return unavailable(el, target) || { ok: true, el, x, y };
    };
    const a = endpoint(from, opts.from, opts.x1, opts.y1);
    if (!a.ok) return a;
    const b = endpoint(to, opts.to, opts.x2 ?? (to ? null : a.x + (opts.dx ?? 0)),
      opts.y2 ?? (to ? null : a.y + (opts.dy ?? 0)));
    if (!b.ok) return b;
    // Sortable widgets shift the destination out of the way. Hold the
    // requested slot in the list's coordinate space instead of chasing it.
    const list = placement && to.parentElement;
    if (placement && (!list || from.parentElement !== list || from === to)) {
      return {ok:false,error:'排序起点和终点必须是同一列表中的不同元素'};
    }
    const listRect = list && getViewportRect(list);
    const listLeft = list?.scrollLeft, listTop = list?.scrollTop;
    const slot = placement && getViewportRect(to);
    if (slot) {
      const u = placement === 'left' ? .25 : placement === 'right' ? .75 : .5;
      const v = placement === 'before' ? .25 : placement === 'after' ? .75 : .5;
      b.x = slot.left + slot.width*u;
      b.y = slot.top + slot.height*v;
      if (!ownsPoint(to,hitAt(b.x,b.y).el)) {
        return {ok:false,notFound:true,error:'指定排序位置已被遮挡'};
      }
    }
    const slotX = b.x, slotY = b.y;
    const verify = slot && !opts.aimOnly && placementCheck(list,from,to,placement);
    // A dragged handle can itself cover the destination. Only skip the
    // source's own painted subtree, never a modal, sibling or third-party
    // frame. A named destination must still be immediately underneath it.
    function overDestination(hit) {
      if (!pointer) return accepts(b.el,hit);
      if (!hit.el || hit.crossOrigin) return false;
      if (ownsPoint(b.el,hit.el)) return true;
      if (!ownsPoint(a.el,hit.el)) return false;
      if (!to) return true; // relative motion, not an HTML drop
      const root = a.el.getRootNode();
      if (root !== to.getRootNode() || !root.elementsFromPoint) return false;
      const under = root.elementsFromPoint(hit.localX,hit.localY).find(el => !a.el.contains(el));
      // A hidden placeholder exposes the list itself once the named
      // sibling has moved. Never release through an intervening overlay.
      if (slot && under === list && to.parentElement === list) {
        const now = getViewportRect(to);
        return b.x < now.left || b.x >= now.right || b.y < now.top || b.y >= now.bottom;
      }
      return !!under && ownsPoint(to,under);
    }
    if (pointer && !slot && to && opts.x2 == null && opts.y2 == null) {
      const r = getViewportRect(to);
      const x = r.left+r.width/2, y = r.top+r.height/2;
      if (overDestination(hitAt(x,y))) { b.x=x; b.y=y; }
    }
    // Revealing the destination can scroll the source out of view.
    const first = hitAt(a.x, a.y, a.el);
    if (!accepts(a.el, first) || !a.el.isConnected || !b.el.isConnected) {
      return { ok: false, notFound: true, error: '拖拽两端无法同时命中，请调整滚动位置' };
    }
    const sourceRecord = recordIdentity(a.el);
    const targetIdentity = actionIdentity(b.el, inferRole(b.el));
    const stillValid = () => a.el.isConnected && b.el.isConnected &&
      recordIdentity(a.el) === sourceRecord && matchesIdentity(b.el, targetIdentity, inferRole(b.el));
    // Preserve the original exposed point within the same element when a
    // reorder changes layout. Explicit coordinates stay in viewport space.
    const anchor = to && !slot && opts.x2 == null && opts.y2 == null ? getViewportRect(to) : null;
    const offsetX = anchor ? (b.x - anchor.left) / anchor.width : 0;
    const offsetY = anchor ? (b.y - anchor.top) / anchor.height : 0;
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    const duration = opts.smooth === false || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 0 : opts.durationMs ?? Math.round(Math.min(280, verify ? 52 + Math.sqrt(distance) * 4 : 85 + Math.sqrt(distance) * 5));
    const adaptive = duration > 0 && opts.steps == null;
    const steps = opts.steps ?? 6;
    const sourceWin = ownerWin(a.el);
    const dt = !pointer && typeof sourceWin.DataTransfer === 'function' ? new sourceWin.DataTransfer() : undefined;
    const id = state.nextDrag = (state.nextDrag || 0) + 1;
    const listeners = new AbortController();
    const start = performance.now();
    let frame, timer, cursor, last, moved = 0, ended = false, started = false, released = false;
    let placementObserver;
    let lastHit = first;
    const emit = (el, type, hit, buttons = 1) => {
      const win = ownerWin(el);
      const init = { bubbles: true, composed: true, cancelable: true, view: win,
        clientX: hit.localX, clientY: hit.localY, button: type === 'pointermove' ? -1 : 0,
        buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true, dataTransfer: dt };
      const EventType = type.startsWith('pointer') ? win.PointerEvent :
        type.startsWith('mouse') ? win.MouseEvent : win.DragEvent;
      return !EventType || el.dispatchEvent(new EventType(type, init));
    };
    const job = state.dragging = { id, ready: false, cancel: abort, finish };
    function stop() {
      ended = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      placementObserver?.disconnect();
      listeners.abort();
      if (cursor) cursor.style.removeProperty('transition-property');
      if (state.dragging === job) state.dragging = null;
      job.wake?.();
    }
    function abort(reason = '拖拽已取消') {
      if (ended) return;
      stop();
      try {
        if (!released) emit(a.el, 'pointercancel', first, 0);
        if (started) emit(a.el, 'dragend', first, 0);
      } catch (_) {}
      state.dragFailure = { id, error: reason, stopBatch:!!verify };
    }
    let px = a.x, py = a.y, progress = 0;
    function move(t) {
      if (!stillValid()) return abort('拖拽途中目标身份已变化');
      if (slot) {
        if (to.parentElement !== list || from.parentElement !== list) return abort('排序列表已变化');
        const rect = getViewportRect(list);
        b.x = slotX + rect.left - listRect.left + (listLeft-list.scrollLeft)*(rect.width/list.offsetWidth || 1);
        b.y = slotY + rect.top - listRect.top + (listTop-list.scrollTop)*(rect.height/list.offsetHeight || 1);
      } else if (anchor) {
        const rect = getViewportRect(to);
        if (!rect.width || !rect.height) return abort('拖拽终点已隐藏');
        b.x = rect.left + offsetX * rect.width;
        b.y = rect.top + offsetY * rect.height;
      }
      // Replan only the remaining segment. A moving target must not pull
      // the cursor through a discontinuity at the start of the next frame.
      const u = t * t * t * (10 + t * (-15 + 6 * t));
      const fraction = t === 1 || progress >= 1 ? 1 : (u - progress) / (1 - progress);
      const x = t === 1 ? b.x : px + (b.x - px) * fraction;
      const y = t === 1 ? b.y : py + (b.y - py) * fraction;
      px = x; py = y; progress = u;
      const hit = hitAt(x, y, t === 1 && !pointer ? b.el : null);
      if (t === 1 && !overDestination(hit)) return abort('拖拽终点已被遮挡');
      if (!hit.el || hit.crossOrigin || !a.el.isConnected || !b.el.isConnected) return abort('拖拽途中目标已变化');
      if (cursor) cursor.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
      if (pointer) lastHit = hit;
      emit(hit.el, 'pointermove', hit);
      if (ended) return;
      emit(hit.el, 'mousemove', hit);
      if (ended) return;
      if (pointer) { moved++; return; }
      if (last !== hit.el) {
        if (last) emit(last, 'dragleave', lastHit);
        if (ended) return;
        emit(hit.el, 'dragenter', hit);
        if (ended) return;
        last = hit.el;
      }
      lastHit = hit;
      emit(hit.el, 'dragover', hit);
      moved++;
    }
    function tick() {
      if (ended) return;
      try {
        const t = duration ? Math.min(1, (performance.now() - start) / duration) : 1;
        if (adaptive) {
          // Reserve the last pointer sample for the host-approved release.
          if (!pointer || t < 1) move(t);
        } else {
          const next = pointer && t === 1 ? steps - 1 : Math.floor(t * steps);
          while (!ended && moved < next) move((moved + 1) / steps);
        }
        if (ended) return;
        if (t < 1) frame = requestAnimationFrame(tick);
        else { job.ready = true; job.wake?.(); }
      } catch (_) { abort('拖拽移动事件失败'); }
    }
    function checkPlacement(result) {
      if (ended || job.ready) return;
      const status = verify();
      if (status === 'changed') return abort('排序期间页面或记录已变化，请重新读取列表');
      // Compositor transforms can finish without a mutation or a new frame
      // in a background tab. Re-read geometry on completion or cancellation.
      if (status.animation && job.motion !== status.animation.finished) {
        job.motion = status.animation.finished;
        job.checkMotion = () => checkPlacement(result);
        watchMotion(job.motion,new WeakRef(job));
      }
      if (status === 'ready') {
        clearTimeout(timer);
        timer = setTimeout(()=>abort('排序确认已过期，请核对列表顺序'),1500);
        placementObserver?.disconnect();
        job.result = {...result,placement,placementVerified:true};
        job.ready = true;
        job.wake?.();
      }
    }
    function finish() {
      // Sliders and canvas tools may commit the last mousemove, ignoring
      // mouseup coordinates. Keep both in one JS task so a queued movement
      // cannot change the result during the host's cancellation check.
      job.ready = false;
      if (pointer) {
        try { move(1); } catch (_) { abort('拖拽移动事件失败'); }
        if (ended) return dragProgress({dragId:id});
      }
      const hit = hitAt(b.x, b.y, pointer ? null : b.el);
      if (!stillValid() || (verify && verify() === 'changed') || !overDestination(hit) ||
          unavailable(b.el, opts.to) || movingBoxAnimation(b.el)) {
        abort('拖拽终点已移动、失效或被遮挡，未释放到目标');
        return dragProgress({dragId:id});
      }
      released = true;
      if (!verify) stop();
      // No automatic retry after pointerdown, even when a handler navigates.
      fx.highlight(b.el, b.x, b.y, true);
      // Mouse-driven sliders, sortable lists and drawing tools do not
      // participate in HTML drag-and-drop. Release on the actual hit.
      const release = pointer ? hit.el : b.el;
      if (!pointer) emit(b.el, 'drop', hit, 0);
      emit(release, 'pointerup', hit, 0);
      if (verify && (ended || verify() === 'changed')) {
        abort('松开指针时排序记录已变化，已停止后续操作');
        return dragProgress({dragId:id});
      }
      emit(release, 'mouseup', hit, 0);
      if (!pointer) emit(a.el, 'dragend', ownerWin(a.el) === ownerWin(b.el) ? hit : first, 0);
      const result = { ok: true, from: { x: Math.round(a.x), y: Math.round(a.y) },
        to: { x: Math.round(b.x), y: Math.round(b.y) }, steps: moved, smooth: duration > 0,
        ...(pointer ? {mode:'pointer'} : {}), durationMs: Math.round(performance.now() - start) };
      if (!verify) return placement ? {...result,placement,placementVerified:false} : result;
      if (ended) return dragProgress({dragId:id});
      // Never replay a gesture to check an asynchronous commit. Reuse the
      // host's cancellable drag signal and consume the result exactly once.
      job.finish = () => {
        const valid = verify() === 'ready';
        stop();
        return valid ? job.result : {...changedTarget(),dispatched:true};
      };
      checkPlacement(result);
      if (ended) return dragProgress({dragId:id});
      // Even a synchronous drop can be rolled back by a queued microtask.
      // Recheck on the host's next progress call without a frame delay.
      if (job.ready) return {ok:true,dragging:true,dragId:id,ready:true};
      clearTimeout(timer);
      timer = setTimeout(()=>abort('未确认目标排序，已停止后续操作，请核对列表顺序'),300);
      placementObserver = new MutationObserver(()=>checkPlacement(result));
      placementObserver.observe(list,{childList:true,subtree:true,attributes:true,characterData:true});
      return {ok:true,dragging:true,dragId:id};
    }
    // Some widgets interpret a second stationary mouse sample reporting no
    // buttons as release. Only filter that duplicate at the current point
    // during this drag. Never swallow a moving pointer, press or release.
    function ignoreIdleEcho(e) {
      if (released || !moved || e.buttons || e.which || e.movementX || e.movementY ||
          e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
          e.target?.ownerDocument !== list.ownerDocument || !list.contains(e.target)) return;
      if (Math.abs(e.clientX-lastHit.localX)<1 && Math.abs(e.clientY-lastHit.localY)<1) e.stopImmediatePropagation();
    }
    if (verify) sourceWin.addEventListener('mousemove',ignoreIdleEcho,{capture:true,signal:listeners.signal});
    const cancel = e => { if (e.isTrusted && (e.type !== 'keydown' || e.key === 'Escape')) abort(); };
    for (const root of new Set([document, a.el.ownerDocument, b.el.ownerDocument])) {
      for (const type of ['pointerdown','keydown','wheel']) {
        root.addEventListener(type, cancel, { capture: true, passive: true, signal: listeners.signal });
      }
    }
    timer = setTimeout(() => abort('拖拽超时，已取消'), duration + 900);
    try {
      fx.highlight(a.el, a.x, a.y, false, '拖拽');
      // highlight is frame-coalesced, so the very first drag on a page
      // can start before its overlay has been painted.
      if (duration) cursor = ensureFxRoot().querySelector('.cursor-wrap');
      emit(a.el, 'pointerdown', first);
      if (!ended) emit(a.el, 'mousedown', first);
      if (!ended && !pointer && !emit(a.el, 'dragstart', first)) abort('页面阻止了拖拽');
      if (!ended) {
        started = !pointer;
        if (adaptive) frame = requestAnimationFrame(tick);
        else tick();
      }
      if (ended) return dragProgress({dragId:id});
      if (job.ready) return finish();
      return { ok: true, dragging: true, dragId: id, durationMs: duration };
    } catch (_) {
      abort('拖拽启动失败');
      return { ok: false, dispatched: true, stopBatch:!!verify, error: '拖拽事件失败，请检查页面状态' };
    }
  }

  function dragProgress({ dragId } = {}) {
    const job = state.dragging;
    if (!job || (dragId != null && job.id !== dragId)) return { ok: false, dispatched: true,
      stopBatch: state.dragFailure?.id === dragId && state.dragFailure?.stopBatch === true,
      error: state.dragFailure?.id === dragId ? state.dragFailure.error : '拖拽上下文已改变' };
    return job.ready ? job.finish() : { ok: true, dragging: true, dragId };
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
    const origin = actionScope();
    const found = editorTarget(opts);
    if (found.ok === false) return found;
    const {el, boundary} = found;
    if (!el) return { ok: false, notFound: true, error: '未找到粘贴目标元素: ' + opts.target };
    if (!acceptRetryTarget(opts,el)) return changedTarget();
    if (el !== document.body) {
      const error = unavailable(el, opts.target, true);
      if (error) return error;
    }
    const valid = editorGuard(el,boundary);
    if (el !== document.body && isVisible(el)) {
      ensureInView(el);
      fx.highlight(el, undefined, undefined, false, '粘贴 · ' + (opts.files && opts.files.length ? '图片' : opts.html ? '富文本' : '文本'));
    }
    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) {}
    }
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (origin !== actionScope()) return changedPage();
    if (!valid()) return changedEditor();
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
        composed: true,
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

    if (origin !== actionScope()) return changedPage();
    if (!valid()) return changedEditor();
    if (!handledByListener && !pastedFiles.length) {
      if (el.isContentEditable) {
        if (!selectionInEditor(el)) return changedEditor();
        if (typeof opts.html === 'string' && opts.html.length > 0) {
          try { doc.execCommand('insertHTML', false, opts.html); } catch (_) {}
        } else if (typeof opts.text === 'string' && opts.text.length > 0) {
          try { doc.execCommand('insertText', false, opts.text); } catch (_) {}
        }
      } else if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof opts.text === 'string') {
        editSelection(el, 'insertFromPaste', opts.text, opts.replace === true, valid);
      }
    }

    if (origin !== actionScope()) return changedPage();
    if (!valid()) return changedEditor();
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
    const viewportOnly = opts.viewport === true;
    const visiblePart = viewportOnly || kind === 'detail' ? viewportReader() : null;
    function onScreen(el, rect = el.getBoundingClientRect()) {
      const style = ownerWin(el).getComputedStyle(el);
      return isVisible(el, style, rect) && visiblePart(el, getViewportRect(el, rect), style);
    }

    if (kind === 'tables') {
      const tables = Array.from(document.querySelectorAll('table')).filter(t => viewportOnly ? onScreen(t) : isVisible(t)).slice(0, 6);
      const md = tables.map(t => tableToMarkdown(t)).filter(Boolean).join('\n');
      return { ok: true, kind: 'tables', count: tables.length, content: md || '(无可见表格)' };
    }

    if (kind === 'forms') {
      const all = readElements(document.body, viewportOnly ? Infinity : 4000);
      const lines = [];
      const readName = nameReader();
      for (const el of all) {
        if (lines.length >= limit) break;
        const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
        if (!isField) continue;
        if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
        if (viewportOnly ? !onScreen(el) : !isVisible(el)) continue;
        const role = inferRole(el);
        const name = readName(el);
        const ref = rememberRef(el, role, name);
        const val = el.isContentEditable ? cleanText(el.textContent, 80) : fieldPreview(el);
        const req = el.required ? ' (required)' : '';
        lines.push(ref + ' [' + role + '] ' + JSON.stringify(name) + (val ? ' value=' + JSON.stringify(val) : '') + req);
      }
      return { ok: true, kind: 'forms', count: lines.length, url: location.href, title: document.title || '', tree: lines.join('\n') };
    }

    if (kind === 'links') {
      const root = document.querySelector('main, article, [role="main"]') || document.body;
      const all = readElements(root, viewportOnly ? Infinity : 3500);
      const seen = new Set();
      const lines = [];
      for (const el of all) {
        if (lines.length >= limit) break;
        if (el.tagName !== 'A' || !el.getAttribute('href')) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1) continue;
        if (viewportOnly && !onScreen(el, r)) continue;
        const href = cleanHref(el.getAttribute('href'));
        const txt = cleanText(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '', 100);
        if (!txt || seen.has(href)) continue;
        seen.add(href);
        const ref = rememberRef(el, inferRole(el), txt, accessibleName(el));
        lines.push(ref + ' ' + JSON.stringify(txt) + ' -> ' + href);
      }
      return { ok: true, kind: 'links', count: lines.length, url: location.href, title: document.title || '', tree: lines.join('\n') };
    }

    if (kind === 'detail') {
      const h1 = document.querySelector('h1');
      const heading = cleanText((h1 && h1.textContent) || document.title || '', 200);
      const excerpt = buildPageExcerpt(1200);
      // 抽取可见核心行动按钮并绑定 @eN（加入购物车/立即购买/保存为草稿/发表等）
      const all = readElements(document.body, viewportOnly ? Infinity : 3000);
      const actions = [];
      const priceHints = [];
      const seenPrice = new Set();
      for (const el of all) {
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 12) continue;
        if (el.children.length === 0 && priceHints.length < 8) {
          const t = cleanText(el.textContent || '', 60);
          if (t && /(?:[¥￥$]\s*\d|已售|月销|评分|好评|折|券后|优惠后)/.test(t) && !seenPrice.has(t) &&
              (!viewportOnly || onScreen(el, r))) {
            seenPrice.add(t);
            priceHints.push(t);
          }
        }
        if (actions.length < 16 && (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button')) {
          if (!onScreen(el, r)) continue;
          const name = accessibleName(el);
          if (!name || name.length > 32) continue;
          const ref = rememberRef(el, inferRole(el), name);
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
    const all = readElements(mainRoot, viewportOnly ? Infinity : 4500);
    const byUrl = new Map();
    for (const el of all) {
      if (el.tagName !== 'A' || !el.getAttribute('href')) continue;
      if (el.closest && el.closest('nav, header, footer, aside')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 32) continue;
      if (viewportOnly && !onScreen(el, r)) continue;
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
      const ref = rememberRef(item.el, inferRole(item.el), item.text, accessibleName(item.el));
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

  // Index only for the lifetime of one synchronous fillForm call. An input
  // handler can rename or replace the next field before the next iteration.
  function affectsFieldNames(record, refs) {
    if (record.type === 'attributes') return true;
    if (record.type === 'childList') {
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) if (node.nodeType !== Node.TEXT_NODE) return true;
      }
    }
    // Validation messages and character counters outside of labels are
    // common. They do not require re-indexing every control on each input.
    const target = record.type === 'characterData' ? record.target.parentElement : record.target;
    for (let el = target; el?.nodeType === Node.ELEMENT_NODE; el = el.parentElement) {
      if (el.matches('label,select,textarea,[contenteditable]') || refs.has(el.id)) return true;
    }
    return false;
  }

  function formFieldIndex(scope) {
    if (scope.index && !scope.changes.takeRecords().some(r => affectsFieldNames(r, scope.refs))) return scope.index;
    scope.refs = new Set();
    scope.changes.disconnect();
    const index = new Map();
    for (const root of queryRoots(scope)) {
      scope.changes.observe(root, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['id','for','name','type','aria-label','aria-labelledby',
          'placeholder','data-placeholder','contenteditable','title','data-title','alt','data-label',
          'data-tooltip','data-original-title'] });
      const labels = labelsById(root);
      for (const el of root.querySelectorAll('input,textarea,select,[contenteditable]')) {
        if (el.matches('input[type="hidden" i],input[type="submit" i],input[type="button" i],input[type="reset" i]')) continue;
        const refs = el.getAttribute('aria-labelledby');
        if (refs) for (const id of refs.split(/\s+/)) if (id) scope.refs.add(id);
        for (const alias of [accessibleName(el, labels), labels.get(el.id)?.textContent,
          el.getAttribute('placeholder'), el.getAttribute('data-placeholder'), el.getAttribute('name'),
          el.getAttribute('title'), el.getAttribute('data-tooltip'), el.getAttribute('data-title')]) {
          if (!alias) continue;
          const key = cleanText(alias, Infinity).toLowerCase();
          if (!index.has(key)) index.set(key, new Set());
          index.get(key).add(el);
        }
      }
    }
    return scope.index = index;
  }

  function formOwner(el) {
    return 'form' in el ? el.form || el.getRootNode() : el.closest('form') || el.getRootNode();
  }

  function automaticSubmit(controls) {
    const form = controls[0].owner;
    if (controls.some(({el, owner}) => !el.isConnected || owner !== form || formOwner(el) !== form)) {
      return { ok: false, error: '字段分属不同表单或已被替换，请明确指定提交按钮' };
    }
    // form.elements includes controls associated via form="…" outside the form.
    const buttons = form.tagName === 'FORM' ? form.elements :
      form.querySelectorAll('button[type="submit"],input[type="submit"]');
    const matches = Array.from(buttons).filter(el => el.type === 'submit' &&
      formOwner(el) === form && isVisible(el));
    if (matches.length !== 1) return { ok: false, error: '无法唯一确定提交按钮，请明确指定提交目标' };
    return click({ target: '提交按钮' }, matches[0]);
  }

  const ambiguousField = Symbol('ambiguous field');
  function resolveFormField(hint, scope) {
    const h = String(hint || '').trim();
    if (!h) return null;
    if (/^(@e\d+|ref=|placeholder[=:]|label[=:]|aria[=:]|role[=:]|text[=:]|css=|#|\.|\[)/i.test(h)) {
      scope.strict = true;
      scope.ambiguous = false;
      const found = resolveTarget(h, scope);
      return scope.ambiguous ? ambiguousField : found;
    }
    const index = formFieldIndex(scope);
    const key = cleanText(h, Infinity).toLowerCase();
    const exact = index.get(key);
    if (exact) {
      const visible = [...exact].filter(el => el.isConnected && isVisible(el));
      if (visible.length > 1) return ambiguousField;
      // A hidden exact match must not redirect a write to a similar field.
      return visible[0] || null;
    }
    const parts = key.split(' ');
    let match = null;
    for (const [alias, fields] of index) {
      if (!parts.every(part => alias.includes(part))) continue;
      for (const el of fields) {
        if (el === match || !el.isConnected || !isVisible(el)) continue;
        if (match) return ambiguousField;
        match = el;
      }
    }
    return match;
  }

  // Bind a retry to the actual document and route, not page-load events:
  // didFinish can arrive during a legitimate wait in the very same document.
  // Only this opaque token crosses IPC, never the route or query string.
  // A per-document nonce also separates two app launches that both start
  // allocating DOM references at 1. It carries no page or user data.
  const documentKey = Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('.');
  let lastAddress = location.href, routeRevision = 0;
  function actionScope() {
    if (location.href !== lastAddress) {
      lastAddress = location.href;
      routeRevision++;
    }
    const probe = window.__wiseProbe;
    return documentKey + '/' + (probe?.routeSeq || 0) + '/' + routeRevision + '/' + state.takeoverSeq;
  }

  // Capture the page together with the actual read. A later operation checks
  // this scope in runAction, before resolving even a plain CSS selector.
  function observePage(read) {
    return opts => {
      const pageToken = actionScope();
      const result = read(opts);
      if (pageToken !== actionScope()) return changedPage();
      if (result.ok !== false) result.pageToken = pageToken;
      return result;
    };
  }

  function changedPage() {
    return {ok:false, pageChanged:true, stopRetry:true, error:'操作期间页面已切换，已停止操作，请重新检查当前页面'};
  }

  function invalidateReferences() {
    clearRegionIndex();
    state.indexedRefs.clear();
    state.refs.clear();
    state.refMeta.clear();
    state.refByElement = new WeakMap();
    state.snapshots.clear();
    retryTargets.clear();
  }

  function takeover() {
    state.takeoverSeq++;
    state.revokedBefore = state.nextRef;
    invalidateReferences();
    fx.clear();
  }

  function revokedRef(value) {
    const ref = parseRefToken(value);
    return ref?.startsWith(state.refPrefix) && Number(ref.slice(state.refPrefix.length)) < state.revokedBefore;
  }

  function routeChanged() {
    invalidateReferences();
    state.activation = null;
    clearPendingInput();
    clearHover();
    stopScroll();
    state.dragging?.cancel('页面已切换，已停止拖拽');
    state.wake?.();
  }

  const actions = {click, hover, fill, select, press, scroll, drag, highlight, upload, paste, fillForm, resumeInput};
  // Reuse the same identity checks for retries, waits and route handoffs.
  // Keep labels, form owners and record keys local to this document.
  const attempts = new WeakMap(), retryTargets = new Map(), waitSelectors = new WeakMap();
  let nextRetry = 0;
  function changedTarget() {
    return {ok:false,stopBatch:true,stopRetry:true,error:'目标或所属记录发生变化，已停止后续操作'};
  }
  function sameRetryTarget(el, saved) {
    const original = saved.node.deref();
    if (original !== el && original?.isConnected) return false;
    return formOwner(el) === saved.owner.deref() &&
      matchesIdentity(el,{...saved.identity,root:saved.root.deref()},inferRole(el));
  }
  function acceptRetryTarget(args, el, key = 'target') {
    const attempt = attempts.get(args);
    if (!attempt) return true;
    const saved = attempt.pins?.[key];
    if (key === 'region' && saved && saved.node.deref() !== el) return false;
    if (saved) return sameRetryTarget(el,saved);
    attempt[key] = el;
    return true;
  }
  function checkScope(scope) {
    const current = actionScope();
    if (scope === current) return {ok:true};
    if (!scope?.startsWith(current + ':')) return changedPage();
    const pins = retryTargets.get(scope);
    if (!pins) return changedTarget();
    for (const saved of Object.values(pins)) {
      const el = saved.node.deref();
      if ((saved === pins.region || saved === pins.observed) && !el?.isConnected) return changedTarget();
      if (saved.rowRef && resolveRef(saved.rowRef) !== el) return changedTarget();
      if (saved.spec && (!el?.isConnected || !el.matches(saved.spec.selector) ||
          regionAnchor(el,saved.spec) !== saved.anchor.deref() ||
          (saved.spec.also && regionAnchor(el,saved.spec.also) !== saved.second.deref()))) return changedTarget();
      if (el?.isConnected && !sameRetryTarget(el,saved)) return changedTarget();
    }
    return {ok:true};
  }
  function routeFollower(locator) {
    return {
      locate() {
        return actionTarget(locator).el;
      },
      pin(observed) {
        const current = actionScope();
        return pinRetryTargets(current,current,{observed});
      },
    };
  }

  function runAction({method, args = {}, scope, routeTarget}, batched = false) {
    if (method !== 'scroll') state.scrollCarry = null;
    const current = actionScope();
    // Consume before dispatch. Only internal auto-wait / batch fallback can
    // resume the same pins, using a private numeric scope. No extra JS call.
    if (scope?.startsWith(current + ':w')) {
      const pins = retryTargets.get(scope);
      const expected = pins && waitSelectors.get(pins);
      retryTargets.delete(scope);
      if (!expected || expected.within !== args.within || expected.also !== args.also ||
          (expected.target && expected.target !== args.target)) return changedTarget();
      waitSelectors.delete(pins);
      scope = current + ':' + ++nextRetry;
      retryTargets.set(scope,pins);
    }
    if (scope != null && scope !== current) {
      const check = checkScope(scope);
      if (!check.ok) return check;
    }
    if (state.revokedBefore && (revokedRef(args.target) || revokedRef(args.within) ||
        revokedRef(args.from) || revokedRef(args.to) || revokedRef(args.container) ||
        (method === 'fillForm' && (revokedRef(args.submit) || Object.keys(args.fields || {}).some(revokedRef))))) {
      return {ok:false, stopBatch:true, stopRetry:true, error:'接管前的元素编号已失效，请重新读取页面'};
    }
    const sourceDocument = !batched && ((method === 'click' && !args.noWait && !args.no_wait) ||
      (method === 'press' && /^(enter|return)$/i.test(args.key)) ||
      (method === 'fill' && args.enter) || (method === 'fillForm' && args.submit) ||
      method === 'resumeInput') && window.__wiseProbe?.documentKey;
    if (sourceDocument) window.__wiseProbe.armRoute?.(routeTarget && routeFollower(routeTarget));
    const attempt = {pins:retryTargets.get(scope)};
    attempts.set(args,attempt);
    let result;
    try {
      result = batched && method === 'select' ? select(args,null,true) : actions[method](args);
    } finally {
      attempts.delete(args);
    }
    if (result.ok !== false && !(batched && result.crossOriginIframe)) {
      if (attempt.pins) retryTargets.delete(scope);
      if (sourceDocument) result.sourceDocument = sourceDocument;
      return result;
    }
    const token = scope ?? current;
    result.retryScope = !result.dispatched && (result.notFound || result.needsHost || result.crossOriginIframe)
      ? pinRetryTargets(current,token,attempt) : token;
    return result;
  }

  function pinRetryTargets(current, token, attempt, receipt = false) {
    for (const key of ['target','from','to','region','observed']) {
      const el = attempt[key];
      if (!el) continue;
      if (!attempt.pins) {
        token = current + ':' + (receipt
          ? 'w' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,'0')).join('')
          : ++nextRetry);
        // Expired or cancelled waits must not retain old DOM subtrees.
        if (retryTargets.size >= 32) retryTargets.delete(retryTargets.keys().next().value);
        retryTargets.set(token,attempt.pins = {});
      }
      const {root,...identity} = actionIdentity(el,inferRole(el));
      attempt.pins[key] = {identity,root:new WeakRef(root),owner:new WeakRef(formOwner(el)),node:new WeakRef(el)};
      if (key === 'region' && attempt.guard?.indexed) {
        attempt.pins[key].rowRef = attempt.guard.ref;
      } else if (key === 'region' && attempt.guard) {
        attempt.pins[key].spec = attempt.guard.spec;
        attempt.pins[key].anchor = new WeakRef(attempt.guard.anchor);
        if (attempt.guard.second) attempt.pins[key].second = new WeakRef(attempt.guard.second);
      }
    }
    return token;
  }

  function fillForm(opts = {}, job) {
    const origin = actionScope();
    const fields = opts.fields && typeof opts.fields === 'object' ? opts.fields : {};
    const entries = Object.entries(fields);
    if (!entries.length) return { ok: false, error: 'fill-form 需要非空 fields 对象' };
    if (opts.submit && opts.submit !== true && typeof opts.submit !== 'string') {
      return { ok: false, error: 'submit 需要布尔值或明确的提交目标' };
    }
    const filled = job?.filled || [];
    const failed = [];
    let retryable = true;
    const controls = job?.controls || [];
    const stale = () => controls.some(({el, owner, identity, hint, exact, checked, selected}) =>
      !el.isConnected || owner !== formOwner(el) || !matchesIdentity(el, identity, inferRole(el)) ||
      (exact && el.value !== String(fields[hint] ?? '')) ||
      (checked != null && el.checked !== checked) ||
      (selected && (selected.length !== el.selectedOptions.length ||
        selected.some((opt, i) => el.selectedOptions[i] !== opt))));
    const invalidated = () => ({ok:false, dispatched:true, filledCount:filled.length,
      error:'已填写字段或所属记录发生变化，已停止后续操作'});
    if (job && stale()) return invalidated();
    const done = new Set(filled.map(item => item.field));
    let stopRetry = false;
    const scope = { observer: new MutationObserver(() => {}), changes: new MutationObserver(() => {}) };
    try {
      for (const [hint, val] of entries) {
        if (done.has(hint)) continue;
        const el = resolveFormField(hint, scope);
        if (el === ambiguousField) {
          retryable = false;
          stopRetry = true;
          failed.push({ field: hint, error: '多个可见字段匹配 ' + hint + '，请指定 @eN 或 CSS' });
          continue;
        }
        if (!el) {
          failed.push({ field: hint, error: '未找到表单字段: ' + hint });
          continue;
        }
        if (controls.some(control => control.el === el)) {
          return {ok:false, dispatched:true, filledCount:filled.length, error:'同一字段被重复指定: ' + hint};
        }
        const args = { target: hint, value: val ?? '', html: opts.html === true };
        const owner = formOwner(el), identity = actionIdentity(el, inferRole(el));
        const res = el.tagName === 'SELECT' ? select(args, el) : fill(args, el);
        if (actionScope() !== origin) return {...changedPage(), dispatched:true,
          filledCount:filled.length + Number(!!res.ok || res.filledCount === 1)};
        if (res?.stopBatch) return {...res,filledCount:filled.length + Number(res.filledCount === 1)};
        if (res && res.ok) {
          controls.push({el, owner, identity, hint, checked:res.checked,
            exact: !el.isContentEditable && el.value === String(val ?? ''),
            selected:el.tagName === 'SELECT' ? Array.from(el.selectedOptions) : null});
          filled.push({ field: hint, tag: el.tagName.toLowerCase() });
        } else {
          retryable = retryable && res?.notFound === true;
          stopRetry ||= res?.dispatched === true || res?.ambiguous === true;
          failed.push({ field: hint, error: res?.error || '填写失败' });
        }
      }
    } finally {
      scope.observer.disconnect();
      scope.changes.disconnect();
    }
    let submitted = false;
    let mayOpenNewTab = false;
    if (failed.length && filled.length && retryable && !stopRetry && !opts.noWait && !opts.no_wait) {
      return deferInput({kind:'form', filled, controls}, {
        filledCount:filled.length, failedCount:failed.length, error:failed[0].error,
      });
    }
    if (opts.submit && failed.length === 0) {
      if (stale()) return invalidated();
      const clickRes = typeof opts.submit === 'string' ? click({ target: opts.submit, strict:true }) : automaticSubmit(controls);
      if (!clickRes.ok) {
        // Fields have already emitted input/change. Do not retry the entire form.
        return { ...(clickRes.pageChanged ? changedPage() : {}), ok: false, submitted: false,
          filledCount: filled.length, failedCount: 0, filled, error: clickRes.error };
      }
      submitted = true;
      mayOpenNewTab = Boolean(clickRes && clickRes.mayOpenNewTab);
    }
    return {
      ok: failed.length === 0,
      ...(retryable && filled.length === 0 && failed.length > 0 ? { notFound: true } : {}),
      ...(stopRetry ? { stopRetry: true } : {}),
      filledCount: filled.length,
      failedCount: failed.length,
      filled,
      ...(failed.length ? { failed, error: failed[0].error } : {}),
      ...(opts.submit ? { submitted } : {}),
      ...(mayOpenNewTab ? { mayOpenNewTab: true } : {}),
    };
  }

  function runDomBatch(opts = {}) {
    const origin = actionScope();
    const steps = Array.isArray(opts.steps) ? opts.steps : [];
    const continueOnError = Boolean(opts.continueOnError);
    const out = [];
    let allOk = true, retryScope = origin;
    for (let i = 0; i < steps.length; i++) {
      if (actionScope() !== origin) {
        out.push(changedPage());
        allOk = false;
        break;
      }
      const st = steps[i];
      const act = st.action;
      const args = st.args || {};
      let res;
      try {
        const method = act === 'key' ? 'press' : act;
        if ((method === 'click' && (args.noWait || args.no_wait)) ||
            ['fill','select','hover','scroll','highlight','press'].includes(method)) {
          res = runAction({method,args,scope:st.scope},true);
          if (res.retryScope) {
            retryScope = res.retryScope;
            delete res.retryScope;
          }
          // No event has been sent into the cross-origin frame yet.
          if (res.crossOriginIframe) res = {ok:false,needsNative:true};
        } else res = { ok: false, error: '不支持的批处理 DOM 动作: ' + act };
      } catch (e) {
        res = { ok: false, error: String(e && e.message || e) };
      }
      out.push(res);
      if (!res || res.ok === false) {
        allOk = false;
        if (!continueOnError || res?.stopBatch || res?.pageChanged) break;
      }
    }
    return { ok: allOk, results: out, ...(!allOk ? {retryScope} : {}) };
  }

  window.__wiseAuto = {
    version: 61,
    waitNativeDown,
    checkNativeHover,
    finishNativeClick,
    finishFocus,
    discardNativeClick,
    runAction,
    checkScope,
    routeChanged,
    takeover,
    snapshot: observePage(snapshot),
    hoverSnapshot: observePage(hoverSnapshot),
    extract: observePage(extract),
    fillForm,
    resumeInput,
    runDomBatch,
    som,
    click,
    fill,
    select,
    press,
    hover,
    finishHover,
    scroll,
    scrollProgress,
    drag,
    dragProgress,
    find: observePage(find),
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
    waitForSignal,
    waitForActivation,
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

fn runtime_userscript_installed() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

fn is_runtime_userscript_installed(label: &str) -> bool {
    runtime_userscript_installed()
        .lock()
        .ok()
        .map(|s| s.contains(label))
        .unwrap_or(false)
}

/// 保守的行级 JS 压缩器：仅在模板字符串外部移除空行、整行 `//` 注释与前导缩进，
/// 保留所有换行符与模板字面量原始内容（不破坏 ASI、正则表达式、URL 或多行字符串）。
fn compact_js_source(src: &str) -> String {
    let mut out = String::with_capacity(src.len() * 3 / 4);
    let mut in_template = false;
    for line in src.split('\n') {
        if !in_template {
            let trimmed = line.trim_start_matches([' ', '\t']);
            if trimmed.is_empty() || trimmed.starts_with("//") {
                continue;
            }
            out.push_str(trimmed);
            out.push('\n');
            update_template_state(trimmed, &mut in_template);
        } else {
            out.push_str(line);
            out.push('\n');
            update_template_state(line, &mut in_template);
        }
    }
    out
}

fn update_template_state(line: &str, in_template: &mut bool) {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if *in_template {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'`' {
                *in_template = false;
            }
            i += 1;
            continue;
        }
        if quote != 0 {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            // 仅在非字符串/非正则上下文结束行扫描（避免把 URL 当注释）
            break;
        }
        if b == b'\'' || b == b'"' {
            quote = b;
            i += 1;
            continue;
        }
        if b == b'`' {
            *in_template = true;
            i += 1;
            continue;
        }
        i += 1;
    }
}

pub(crate) fn compacted_early_diagnostics_js() -> &'static str {
    static JS: OnceLock<String> = OnceLock::new();
    JS.get_or_init(|| compact_js_source(EARLY_DIAGNOSTICS_INIT_JS))
        .as_str()
}

fn compacted_runtime_js() -> &'static str {
    static JS: OnceLock<String> = OnceLock::new();
    JS.get_or_init(|| compact_js_source(WEB_AUTOMATION_RUNTIME_JS))
        .as_str()
}

#[cfg(target_os = "macos")]
unsafe fn format_wk_eval_error(label: &str, error: *mut objc2::runtime::AnyObject) -> String {
    use objc2::runtime::AnyObject;
    use std::ffi::{c_char, CStr};

    if error.is_null() {
        return "页面脚本执行失败".to_string();
    }
    let domain_obj: *mut AnyObject = objc2::msg_send![error, domain];
    let domain = if !domain_obj.is_null() {
        let utf8: *const c_char = objc2::msg_send![domain_obj, UTF8String];
        if !utf8.is_null() {
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    let code: isize = objc2::msg_send![error, code];
    if domain == "WKErrorDomain" && code == 2 {
        on_webview_process_terminated(label);
        return "网页渲染进程已异常终止，正在恢复，请重新读取页面".to_string();
    }
    if domain == "WKErrorDomain" && code == 3 {
        return "内置浏览器标签页已关闭或失效".to_string();
    }
    let desc_obj: *mut AnyObject = objc2::msg_send![error, localizedDescription];
    if !desc_obj.is_null() {
        let utf8: *const c_char = objc2::msg_send![desc_obj, UTF8String];
        if !utf8.is_null() {
            let msg = CStr::from_ptr(utf8).to_string_lossy().into_owned();
            if !msg.is_empty() {
                return format!("页面脚本执行失败：{msg}");
            }
        }
    }
    format!("页面脚本执行失败（{domain}:{code}）")
}

#[cfg(target_os = "macos")]
unsafe fn extract_wk_eval_string(value: *mut objc2::runtime::AnyObject) -> Result<String, String> {
    use objc2_foundation::{NSNumber, NSString};

    if value.is_null() {
        return Ok("null".to_string());
    }
    let obj = &*value;
    if let Some(s) = obj.downcast_ref::<NSString>() {
        return Ok(s.to_string());
    }
    if let Some(n) = obj.downcast_ref::<NSNumber>() {
        return Ok(n.as_f64().to_string());
    }
    let desc: *mut objc2::runtime::AnyObject = objc2::msg_send![obj, description];
    if !desc.is_null() {
        if let Some(s) = (&*desc).downcast_ref::<NSString>() {
            return Ok(s.to_string());
        }
    }
    Err("页面脚本未返回有效结果".to_string())
}

#[cfg(target_os = "macos")]
async fn eval_webview_json(
    webview: &tauri::Webview,
    script: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;

    let label = webview.label().to_owned();
    let script_owned = script.to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    webview
        .with_webview(move |platform_webview| {
            if tx.is_closed() {
                return;
            }
            unsafe {
                let wk = platform_webview.inner() as *mut AnyObject;
                if wk.is_null() {
                    let _ = tx.send(Err("WKWebView 实例为空".to_string()));
                    return;
                }
                let world: *mut AnyObject =
                    objc2::msg_send![objc2::class!(WKContentWorld), pageWorld];
                let source = NSString::from_str(&script_owned);
                let sender = Mutex::new(Some(tx));
                let err_label = label.clone();
                let block = RcBlock::new(move |value: *mut AnyObject, error: *mut AnyObject| {
                    if let Ok(mut guard) = sender.lock() {
                        if let Some(tx) = guard.take() {
                            if tx.is_closed() {
                                return;
                            }
                            let res = if !error.is_null() {
                                Err(format_wk_eval_error(&err_label, error))
                            } else {
                                extract_wk_eval_string(value)
                            };
                            let _ = tx.send(res);
                        }
                    }
                });
                let _: () = objc2::msg_send![
                    wk,
                    evaluateJavaScript: &*source,
                    inFrame: std::ptr::null::<AnyObject>(),
                    inContentWorld: world,
                    completionHandler: &*block
                ];
            }
        })
        .map_err(|e| format!("页面脚本执行失败：{e}"))?;
    let raw = tokio::time::timeout(Duration::from_millis(timeout_ms), rx)
        .await
        .map_err(|_| format!("页面脚本执行超时（>{timeout_ms}ms）"))?
        .map_err(|_| "页面脚本回调通道异常关闭".to_string())??;
    serde_json::from_str(&raw).or_else(|_| unwrap_eval_json(&raw))
}

#[cfg(not(target_os = "macos"))]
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

#[cfg(target_os = "macos")]
async fn call_runtime_fast_macos(
    webview: &tauri::Webview,
    method: &str,
    args_json: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;

    const FAST_BODY: &str = "var a=window.__wiseAuto;if(!a||a.version!==61)return '{\"__wiseNeedInit\":true}';try{return JSON.stringify(a[m](JSON.parse(aJson)));}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}";

    let label = webview.label().to_owned();
    let method_owned = method.to_owned();
    let args_owned = args_json.to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    webview
        .with_webview(move |platform_webview| {
            if tx.is_closed() {
                return;
            }
            unsafe {
                let wk = platform_webview.inner() as *mut AnyObject;
                if wk.is_null() {
                    let _ = tx.send(Err("WKWebView 实例为空".to_string()));
                    return;
                }
                let world: *mut AnyObject =
                    objc2::msg_send![objc2::class!(WKContentWorld), pageWorld];
                let source = NSString::from_str(FAST_BODY);
                let dict: *mut AnyObject =
                    objc2::msg_send![objc2::class!(NSMutableDictionary), dictionaryWithCapacity: 2usize];
                if !dict.is_null() {
                    let k_m = NSString::from_str("m");
                    let v_m = NSString::from_str(&method_owned);
                    let k_a = NSString::from_str("aJson");
                    let v_a = NSString::from_str(&args_owned);
                    let _: () = objc2::msg_send![dict, setObject: &*v_m, forKey: &*k_m];
                    let _: () = objc2::msg_send![dict, setObject: &*v_a, forKey: &*k_a];
                }
                let sender = Mutex::new(Some(tx));
                let err_label = label.clone();
                let block = RcBlock::new(move |value: *mut AnyObject, error: *mut AnyObject| {
                    if let Ok(mut guard) = sender.lock() {
                        if let Some(tx) = guard.take() {
                            if tx.is_closed() {
                                return;
                            }
                            let res = if !error.is_null() {
                                Err(format_wk_eval_error(&err_label, error))
                            } else {
                                extract_wk_eval_string(value)
                            };
                            let _ = tx.send(res);
                        }
                    }
                });
                let _: () = objc2::msg_send![
                    wk,
                    callAsyncJavaScript: &*source,
                    arguments: dict,
                    inFrame: std::ptr::null::<AnyObject>(),
                    inContentWorld: world,
                    completionHandler: &*block
                ];
            }
        })
        .map_err(|e| format!("调度页面运行时失败：{e}"))?;
    let raw = tokio::time::timeout(Duration::from_millis(timeout_ms), rx)
        .await
        .map_err(|_| format!("页面脚本执行超时（>{timeout_ms}ms）"))?
        .map_err(|_| "页面脚本回调通道异常关闭".to_string())??;
    serde_json::from_str(&raw).map_err(|e| format!("解析页面返回值失败：{e}"))
}

#[cfg(target_os = "macos")]
fn ensure_runtime_userscript_installed(webview: &tauri::Webview, label: &str) {
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;

    let should_install = runtime_userscript_installed()
        .lock()
        .ok()
        .map(|mut set| set.insert(label.to_string()))
        .unwrap_or(false);
    if !should_install {
        return;
    }
    let src = format!(
        "(function(){{try{{if(window!==window.top)return;const wiseDocumentScope='9'+String((crypto.getRandomValues(new Uint32Array(1))[0]%899999)+100000);{rt}}}catch(_){{}}}})();",
        rt = compacted_runtime_js()
    );
    let _ = webview.with_webview(move |platform_webview| unsafe {
        let wk = platform_webview.inner() as *mut AnyObject;
        if wk.is_null() {
            return;
        }
        let cfg: *mut AnyObject = objc2::msg_send![wk, configuration];
        if cfg.is_null() {
            return;
        }
        let ucc: *mut AnyObject = objc2::msg_send![cfg, userContentController];
        if ucc.is_null() {
            return;
        }
        let Some(cls) = objc2::runtime::AnyClass::get(c"WKUserScript") else {
            return;
        };
        let alloc: *mut AnyObject = objc2::msg_send![cls, alloc];
        let ns_src = NSString::from_str(&src);
        // WKUserScriptInjectionTimeAtDocumentEnd = 1, forMainFrameOnly = true
        let script: *mut AnyObject = objc2::msg_send![
            alloc,
            initWithSource: &*ns_src,
            injectionTime: 1isize,
            forMainFrameOnly: true
        ];
        if !script.is_null() {
            let _: () = objc2::msg_send![ucc, addUserScript: script];
            let _: () = objc2::msg_send![script, release];
        }
    });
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

// A full runtime injection reserves a process-unique, prefix-free namespace.
// Repeated installs in the same document keep the namespace already in JS.
// Two decimal digits encode 10 + the width, so leading zeroes are unnecessary.
fn runtime_ref_scope(serial: u64) -> String {
    let digits = serial.to_string();
    format!("{}{digits}", 10 + digits.len())
}

static NEXT_RUNTIME_SCOPE: AtomicU64 = AtomicU64::new(1);
static NEXT_WAIT_CONDITION: AtomicU64 = AtomicU64::new(1);

async fn call_runtime(
    webview: &tauri::Webview,
    method: &str,
    args: &impl serde::Serialize,
    timeout_ms: u64,
) -> Result<Value, String> {
    let label = webview.label();
    let epoch = web_preview::page_load_seq(label);
    // Stamp the generation captured BEFORE the read. A takeover during IPC
    // must invalidate this observation even if the document did not change.
    let observed = matches!(method, "snapshot" | "hoverSnapshot" | "extract" | "find")
        .then(|| current_cancel_generation(label));
    let stamp = |mut value: Value| {
        if let (Some(gen), Some(scope)) = (observed, value.get("pageToken").and_then(Value::as_str)) {
            value["pageToken"] = json!(format!("{gen}:{scope}"));
        }
        value
    };
    let method_json = serde_json::to_string(method).unwrap_or_else(|_| "\"\"".to_string());
    let args_json = serde_json::to_string(args).map_err(|e| e.to_string())?;

    // 快路径：运行时已驻留页面内存（或已注册按需 WKUserScript）时直接走结构化参数调用
    if is_runtime_cached_for(label, epoch) || is_runtime_userscript_installed(label) {
        #[cfg(target_os = "macos")]
        let fast_res = call_runtime_fast_macos(webview, method, &args_json, timeout_ms).await?;
        #[cfg(not(target_os = "macos"))]
        let fast_res = {
            let fast_script = format!(
                "(function(){{try{{var a=window.__wiseAuto;if(!a||a.version!=={ver})return '{{\"__wiseNeedInit\":true}}';return JSON.stringify(a[{method_json}]({args_json}));}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()",
                ver = RUNTIME_VERSION,
            );
            eval_webview_json(webview, &fast_script, timeout_ms).await?
        };
        if fast_res.get("__wiseNeedInit").and_then(Value::as_bool) != Some(true) {
            mark_runtime_cached(label, web_preview::page_load_seq(label).max(epoch));
            return Ok(stamp(fast_res));
        }
    }

    // 首次注入或页面重载后自动回退为单次紧凑注入+调用，并缓存当前加载代数与按需 WKUserScript
    let full_script = format!(
        "(function(){{ try {{ const wiseDocumentScope = '{scope}'; {runtime}; const res = window.__wiseAuto[{method_json}]({args_json}); return JSON.stringify(res); }} catch (e) {{ return JSON.stringify({{ ok: false, error: String(e && e.message || e) }}); }} }})()",
        runtime = compacted_runtime_js(),
        scope = runtime_ref_scope(NEXT_RUNTIME_SCOPE.fetch_add(1, Ordering::Relaxed)),
    );
    let res = eval_webview_json(webview, &full_script, timeout_ms).await?;
    mark_runtime_cached(label, web_preview::page_load_seq(label).max(epoch));
    #[cfg(target_os = "macos")]
    ensure_runtime_userscript_installed(webview, label);
    Ok(stamp(res))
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
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGImageRetain(image: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGImageRelease(image: *mut std::ffi::c_void);
}

#[cfg(target_os = "macos")]
struct OwnedCgImage(*mut std::ffi::c_void);

#[cfg(target_os = "macos")]
unsafe impl Send for OwnedCgImage {}

#[cfg(target_os = "macos")]
impl Drop for OwnedCgImage {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CGImageRelease(self.0) };
        }
    }
}

#[cfg(target_os = "macos")]
enum SnapshotImage {
    CgImage(OwnedCgImage),
    Tiff(Vec<u8>),
}

#[cfg(target_os = "macos")]
fn encode_bitmap_rep_blocking(
    rep: &objc2_app_kit::NSBitmapImageRep,
    is_jpeg: bool,
    quality: f64,
) -> Result<(Vec<u8>, u32, u32), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSBitmapImageFileType;
    use objc2_foundation::{NSData, NSDictionary, NSNumber, NSString};

    unsafe {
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
                rep,
                representationUsingType: NSBitmapImageFileType::JPEG,
                properties: &*props
            ];
            encoded
        } else {
            let props: objc2::rc::Retained<NSDictionary<NSString, AnyObject>> =
                objc2::msg_send![objc2::class!(NSDictionary), dictionary];
            let encoded: Option<objc2::rc::Retained<NSData>> = objc2::msg_send![
                rep,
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
fn encode_snapshot_image_blocking(
    image: SnapshotImage,
    is_jpeg: bool,
    quality: f64,
) -> Result<(Vec<u8>, u32, u32), String> {
    use objc2_app_kit::NSBitmapImageRep;
    use objc2_foundation::NSData;

    match image {
        SnapshotImage::CgImage(owned) => unsafe {
            let alloc: *mut objc2::runtime::AnyObject =
                objc2::msg_send![objc2::class!(NSBitmapImageRep), alloc];
            let rep_ptr: *mut objc2::runtime::AnyObject =
                objc2::msg_send![alloc, initWithCGImage: owned.0];
            if rep_ptr.is_null() {
                return Err("无法从 CGImage 创建位图表示".to_string());
            }
            let rep = objc2::rc::Retained::from_raw(rep_ptr as *mut NSBitmapImageRep)
                .ok_or_else(|| "无法从 CGImage 创建位图表示".to_string())?;
            encode_bitmap_rep_blocking(&rep, is_jpeg, quality)
        },
        SnapshotImage::Tiff(tiff_bytes) => {
            let tiff = NSData::with_bytes(&tiff_bytes);
            let rep = NSBitmapImageRep::imageRepWithData(&tiff)
                .ok_or_else(|| "无法创建位图表示".to_string())?;
            encode_bitmap_rep_blocking(&rep, is_jpeg, quality)
        }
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

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<SnapshotImage, String>>();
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
                    // 主线程零拷贝 retain CGImage（O(1)），避免同步 TIFF 序列化阻塞 UI；JPEG/PNG 编码全部移至后台线程
                    let result = (|| -> Result<SnapshotImage, String> {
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
                        let cg: *mut std::ffi::c_void = objc2::msg_send![
                            image,
                            CGImageForProposedRect: std::ptr::null_mut::<NSRect>(),
                            context: std::ptr::null_mut::<AnyObject>(),
                            hints: std::ptr::null_mut::<AnyObject>()
                        ];
                        if !cg.is_null() {
                            let retained = CGImageRetain(cg);
                            return Ok(SnapshotImage::CgImage(OwnedCgImage(retained)));
                        }
                        let tiff: Option<objc2::rc::Retained<NSData>> =
                            objc2::msg_send![image, TIFFRepresentation];
                        let tiff = tiff.ok_or_else(|| "无法获取图像 TIFF 数据".to_string())?;
                        Ok(SnapshotImage::Tiff(tiff.to_vec()))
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

    let snapshot_img = tokio::time::timeout(Duration::from_millis(8000), rx)
        .await
        .map_err(|_| "原生截图超时".to_string())?
        .map_err(|_| "原生截图回调异常关闭".to_string())??;

    tokio::task::spawn_blocking(move || encode_snapshot_image_blocking(snapshot_img, is_jpeg, quality))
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

#[cfg(any(target_os = "macos", test))]
fn native_dispatch_check(cancelled: bool, queued: Duration, pressed: usize) -> Result<(), &'static str> {
    if cancelled || queued > Duration::from_millis(200) {
        return Err("原生点击已取消或落点已过期，请重新读取页面");
    }
    // WebKit samples the system button mask even for an event delivered
    // directly to the view. Never join a physical press or drag in progress.
    if pressed != 0 {
        return Err("鼠标按键仍按下，已停止原生点击，请核对页面后继续");
    }
    Ok(())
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
    generation: u64,
    wait_down: Option<u64>,
) -> Result<(), String> {
    let Some(id) = wait_down else {
        return send_mouse_events(webview,x,y,right,double,generation,MousePhase::Pair).await;
    };
    // An active text input context can process the two events asynchronously.
    // Keep the release paired even if the caller drops its request while
    // waiting for the page. The normal receipt still verifies the full click.
    let view = webview.clone();
    tauri::async_runtime::spawn(async move {
        send_mouse_events(&view,x,y,false,false,generation,MousePhase::Down).await?;
        let expr = format!("window.__wiseAuto.waitNativeDown({id})");
        let _ = evaluate_expression(&view,view.label(),&expr,100).await;
        send_mouse_events(&view,x,y,false,false,generation,MousePhase::Up).await
    }).await.map_err(|e| format!("原生点击调度中断：{e}"))?
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, PartialEq)]
enum MousePhase { Pair, Down, Up }

#[cfg(target_os = "macos")]
async fn send_mouse_events(
    webview: &tauri::Webview,
    x: f64,
    y: f64,
    right: bool,
    double: bool,
    generation: u64,
    phase: MousePhase,
) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSPoint, NSRect};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_cell = std::sync::Arc::new(Mutex::new(Some(tx)));
    let tx_for_cb = tx_cell.clone();
    let label = webview.label().to_owned();
    let queued = Instant::now();

    webview
        .with_webview(move |platform_webview| {
            // Never dispatch a stale point after a queued cancellation or a
            // stalled AppKit run loop. The page guard is deliberately short.
            let check = if phase == MousePhase::Up { Ok(()) } else {
                native_dispatch_check(current_cancel_generation(&label) != generation,
                    queued.elapsed(), objc2_app_kit::NSEvent::pressedMouseButtons())
            };
            if let Err(reason) = check {
                if let Ok(mut sender) = tx_for_cb.lock() {
                    if let Some(tx) = sender.take() {
                        let _ = tx.send(Err(reason.to_owned()));
                    }
                }
                return;
            }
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
                            // Keep timestamps ordered even when several clicks
                            // arrive inside one frame. Never date a release 15ms
                            // into the future, beyond the next physical press.
                            let down_time = timestamp + (click_count - 1) as f64 * 0.000002;
                            let down_ev: *mut AnyObject = objc2::msg_send![
                                objc2::class!(NSEvent),
                                mouseEventWithType: down_type,
                                location: win_pt,
                                modifierFlags: flags,
                                timestamp: down_time,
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
                                timestamp: down_time + 0.000001,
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
                                if phase != MousePhase::Up {
                                    let _: () = objc2::msg_send![wk_webview, mouseDown: down_ev];
                                }
                                if phase != MousePhase::Down {
                                    let _: () = objc2::msg_send![wk_webview, mouseUp: up_ev];
                                }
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
    _generation: u64,
    _wait_down: Option<u64>,
) -> Result<(), String> {
    Err("当前平台暂不支持原生 isTrusted 点击事件注入".to_string())
}

fn native_click_error(message: &str) -> CollabError {
    CollabError::new(codes::INVALID_STATE, message)
        .with_details(json!({"stopRetry":true,"stopBatch":true}))
}

#[cfg(target_os = "macos")]
async fn confirm_native_click(
    wv: &tauri::Webview, label: &str, generation: u64, prev_seq: u64, id: u64,
    timeout_ms: u64, out: &mut Value,
) -> CResult<()> {
    // Await the actual trusted events, including for noWait (which skips
    // navigation settling). Never replay a click with an uncertain outcome.
    let script = format!("return await window.__wiseAuto.finishNativeClick({id});");
    let result = if let Ok(mut rx) = schedule_webkit_script(wv, script, true) {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.min(5000));
        loop {
            let next = deadline.min(tokio::time::Instant::now() + Duration::from_millis(25));
            if let Ok(reply) = tokio::time::timeout_at(next, &mut rx).await {
                break reply.ok().and_then(Result::ok);
            }
            if current_cancel_generation(label) != generation || tokio::time::Instant::now() >= deadline {
                break None;
            }
        }
    } else {
        None
    };
    if current_cancel_generation(label) != generation {
        return Err(native_click_error("原生点击期间用户已接管，请重新读取页面"));
    }
    match result.as_deref() {
        Some("local" | "delivered") => {
            out["nativeVerified"] = json!(true);
            if result.as_deref() == Some("local") {
                out["localChange"] = json!(true);
            }
        }
        Some("changed") => return Err(native_click_error("原生点击期间目标或所属记录已变化，已停止后续操作")),
        // A full navigation can destroy the old JS context before the
        // receipt reaches the host. Preserve normal navigation handling.
        None if web_preview::page_load_seq(label) != prev_seq => {
            out["nativeVerified"] = json!(false);
        }
        _ => return Err(native_click_error("未确认完整的原生点击事件，已停止后续操作，请核对页面结果")),
    }
    Ok(())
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

fn revoke_webview_actions(app: &AppHandle, label: &str) {
    if let Ok(wv) = web_preview::preview_webview_checked(app, label) {
        let _ = wv.eval("window.__wiseAuto?.takeover?.()");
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

fn action_tab_arg<'a>(action: &str, body: &'a Value) -> Option<&'a str> {
    if action == "highlight" {
        // "label" is the annotation text for this action.
        str_field(body, &["tab", "tabId"])
    } else {
        target_tab_arg(body)
    }
}

fn matches_requested_page(actual: &str, requested: &str) -> bool {
    let requested = requested.trim();
    let Ok(actual) = tauri::Url::parse(actual) else { return false };
    if requested.contains("://") || requested.starts_with("about:") {
        // A different path, query, port or hash on the same host is a different page.
        return tauri::Url::parse(requested).is_ok_and(|target| target == actual);
    }
    let Ok(target) = tauri::Url::parse(&format!("https://{requested}")) else { return false };
    let Some(host) = target.host_str() else { return false };
    let actual_host = actual.host_str().unwrap_or_default();
    (actual_host == host || actual_host.strip_prefix("www.") == Some(host))
        && actual.port() == target.port()
        && (!requested.contains(['/', '?', '#'])
            || (actual.path() == target.path()
                && actual.query() == target.query()
                && actual.fragment() == target.fragment()))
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

#[derive(Clone, Copy, Debug, PartialEq)]
enum OpenMilestone {
    Auto,
    DomContentLoaded,
    Load,
}

impl OpenMilestone {
    fn parse(body: &Value, wait: bool) -> CResult<Self> {
        match body.get("waitUntil").map(Value::as_str) {
            None => Ok(Self::Auto),
            Some(_) if !wait => Err(CollabError::invalid("--wait-until 不能与 --no-wait 同用")),
            Some(Some("auto")) => Ok(Self::Auto),
            Some(Some("domcontentloaded")) => Ok(Self::DomContentLoaded),
            Some(Some("load")) => Ok(Self::Load),
            _ => Err(CollabError::invalid("waitUntil 仅支持 auto、domcontentloaded 或 load")),
        }
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct OpenDocument {
    url: String,
    title: String,
    ready_state: String,
    has_body: bool,
    document_key: String,
    dom_ready: bool,
    load_ready: bool,
    static_ready: bool,
    pending: bool,
    route_seq: u64,
    route_status: String,
    route_scope: Option<String>,
}

impl OpenDocument {
    fn reached(&self, milestone: OpenMilestone, loading: bool, elapsed: u64) -> bool {
        if self.pending || self.url.is_empty() || self.url.starts_with("about:blank") {
            return false;
        }
        let complete = self.ready_state == "complete";
        match milestone {
            OpenMilestone::Load => complete && self.load_ready,
            OpenMilestone::DomContentLoaded => self.dom_ready || complete,
            OpenMilestone::Auto => {
                complete || (self.ready_state == "interactive"
                    && (self.dom_ready || self.document_key.is_empty())
                    && (self.static_ready || is_page_usable(&self.url, &self.ready_state, loading, self.has_body, elapsed)))
            }
        }
    }

    fn replaced(&self, previous: &Self, requested: &str, finished: bool) -> bool {
        if self.url.is_empty() {
            return false;
        }
        // Fragment-only navigation deliberately keeps the same document.
        if previous.url != self.url && self.url.split('#').next() == previous.url.split('#').next()
            && matches_requested_page(&self.url, requested)
        {
            return true;
        }
        if previous.document_key.is_empty() || self.document_key.is_empty() {
            return finished;
        }
        self.document_key != previous.document_key
    }
}

async fn read_open_document(wv: &tauri::Webview) -> OpenDocument {
    let script = r#"(() => {
      let state = {};
      try { state = window.__wiseProbe?.openState?.() || {}; } catch (_) {}
      return JSON.stringify({...state,url:location.href,title:document.title||'',readyState:document.readyState,
        hasBody:Boolean(document.body?.childElementCount)});
    })()"#;
    eval_webview_json(wv, script, 500).await.ok()
        .and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default()
}

fn open_timeout(timeout_ms: u64) -> CollabError {
    CollabError::new(codes::INVALID_STATE, format!("等待目标文档就绪超时（{timeout_ms}ms），已停止后续操作"))
        .with_details(json!({"stopBatch":true}))
}

fn load_error_collab_error(err: &web_preview::PreviewLoadError) -> CollabError {
    CollabError::new(codes::INVALID_STATE, format!("页面加载失败：{}", err.message)).with_details(
        json!({
            "stopBatch": true,
            "loadError": {
                "domain": err.domain,
                "code": err.code,
                "url": err.url,
            }
        }),
    )
}

#[cfg(target_os = "macos")]
async fn wait_open_milestone_or_event(
    wv: &tauri::Webview,
    label: &str,
    milestone: OpenMilestone,
    prev_seq: u64,
    start_gen: u64,
    remaining: Duration,
) {
    let milestone_str = match milestone {
        OpenMilestone::Auto => "auto",
        OpenMilestone::DomContentLoaded => "domcontentloaded",
        OpenMilestone::Load => "load",
    };
    let budget = remaining.min(Duration::from_millis(SIGNAL_WAIT_SLICE_MS));
    let script = format!(
        "return await (window.__wiseProbe?.waitOpenMilestone?.('{milestone_str}', {}) ?? Promise.resolve(false));",
        budget.as_millis()
    );
    let Ok(mut rx) = schedule_webkit_script(wv, script, false) else {
        web_preview::wait_state_change_or_timeout(remaining.min(Duration::from_millis(WAIT_POLL_INTERVAL_MS))).await;
        return;
    };
    let deadline = tokio::time::Instant::now() + budget;
    loop {
        if current_cancel_generation(label) != start_gen
            || web_preview::last_load_error_since(label, prev_seq).is_some()
        {
            return;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return;
        }
        let tick = (deadline - now).min(Duration::from_millis(25));
        tokio::select! {
            _ = &mut rx => return,
            _ = web_preview::wait_state_change_or_timeout(tick) => {
                if web_preview::page_load_seq(label) != prev_seq
                    || web_preview::last_load_error_since(label, prev_seq).is_some()
                {
                    return;
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
async fn wait_open_milestone_or_event(
    _wv: &tauri::Webview,
    _label: &str,
    _milestone: OpenMilestone,
    _prev_seq: u64,
    _start_gen: u64,
    remaining: Duration,
) {
    web_preview::wait_state_change_or_timeout(
        remaining.min(Duration::from_millis(WAIT_POLL_INTERVAL_MS)),
    )
    .await;
}

async fn handle_open(app: &AppHandle, body: &Value) -> CResult<Value> {
    let started = Instant::now();
    let start_global_gen = current_global_cancel_generation();
    let wait = bool_field(body, &["wait"], true);
    let milestone = OpenMilestone::parse(body, wait)?;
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
        let previous = if wait { Some(read_open_document(&wv).await) } else { None };
        if current_cancel_generation(&label) != start_gen {
            return Err(cancelled_error());
        }
        let prev_finished = web_preview::last_page_load_finished_ms(&label);
        let prev_seq = web_preview::page_load_seq(&label);
        wv.navigate(parsed)
            .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
        let mut timed_out = false;
        let (url, title, ready) = if let Some(previous) = previous {
            loop {
                if current_cancel_generation(&label) != start_gen {
                    return Err(cancelled_error());
                }
                let elapsed = started.elapsed().as_millis() as u64;
                let finished = web_preview::last_page_load_finished_ms(&label) > prev_finished;
                if finished || web_preview::page_load_seq(&label) != prev_seq || elapsed >= WAIT_POLL_INTERVAL_MS {
                    let doc = read_open_document(&wv).await;
                    if doc.replaced(&previous, &normalized, finished) {
                        if doc.reached(milestone, !finished, elapsed) {
                            break (doc.url, doc.title, doc.ready_state);
                        }
                        if elapsed >= timeout_ms && milestone == OpenMilestone::Auto {
                            timed_out = true;
                            break (doc.url, doc.title, doc.ready_state);
                        }
                    }
                }
                if elapsed >= timeout_ms {
                    return Err(open_timeout(timeout_ms));
                }
                if let Some(err) = web_preview::last_load_error_since(&label, prev_seq) {
                    return Err(load_error_collab_error(&err));
                }
                let remaining = Duration::from_millis(timeout_ms - elapsed);
                if web_preview::page_load_seq(&label) != prev_seq {
                    wait_open_milestone_or_event(&wv, &label, milestone, prev_seq, start_gen, remaining).await;
                } else {
                    web_preview::wait_state_change_or_timeout(
                        remaining.min(Duration::from_millis(WAIT_POLL_INTERVAL_MS)),
                    )
                    .await;
                }
            }
        } else {
            let (url, title, ready, _) = read_basic_state(&wv).await;
            (url, title, ready)
        };
        if current_cancel_generation(&label) != start_gen {
            return Err(cancelled_error());
        }
        web_preview::set_active_preview_label(&label);
        let mut out = json!({
            "opened": true,
            "label": label,
            "url": url,
            "title": title,
            "readyState": ready,
            "elapsedMs": started.elapsed().as_millis() as u64,
        });
        if timed_out {
            out["timedOutWaitingLoad"] = json!(true);
            return Ok(out);
        }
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
    let mut reload_documents = HashMap::new();
    if wait && reload_requested {
        if let Some(target) = str_field(body, &["url"]) {
            for tab in prev_tabs.iter().filter(|t| matches_requested_page(&t.url, target)) {
                if let Ok(wv) = web_preview::preview_webview_checked(app, &tab.label) {
                    reload_documents.insert(tab.label.clone(), read_open_document(&wv).await);
                }
            }
        }
        if current_global_cancel_generation() != start_global_gen {
            return Err(cancelled_error());
        }
    }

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
        // Prefer an exact URL, including query and hash. Allow a new redirected
        // tab when no exact tab appeared (also covers site aliases/searches).
        let candidate = tabs
            .iter()
            .find(|t| !prev_labels.contains(&t.label) && matches_requested_page(&t.url, &requested_url))
            .or_else(|| tabs.iter().find(|t| !prev_labels.contains(&t.label) && !t.url.starts_with("about:blank")))
            .or_else(|| {
                tabs.iter().find(|t| {
                    if !matches_requested_page(&t.url, &requested_url) {
                        return false;
                    }
                    if reload_requested {
                        let prev = prev_finished.get(&t.label).copied().unwrap_or(0);
                        reload_documents.contains_key(&t.label)
                            || web_preview::last_page_load_finished_ms(&t.label) > prev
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
            if let Ok(wv) = web_preview::preview_webview_checked(app, &found.label) {
                let doc = read_open_document(&wv).await;
                let url = &doc.url;
                if let Some(previous) = reload_documents.get(&found.label) {
                    let finished = web_preview::last_page_load_finished_ms(&found.label)
                        > prev_finished.get(&found.label).copied().unwrap_or(0);
                    if !doc.replaced(previous, &requested_url, finished) {
                        web_preview::wait_state_change_or_timeout(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
                        continue;
                    }
                }
                // pushState can leave the native metadata pointing at a previous route.
                if prev_urls.get(&found.label) == Some(&found.url)
                    && !matches_requested_page(url, &requested_url)
                {
                    web_preview::wait_state_change_or_timeout(Duration::from_millis(WAIT_POLL_INTERVAL_MS)).await;
                    continue;
                }
                matched_label = Some(found.label.clone());
                if doc.reached(milestone, found.loading, elapsed_ms) {
                    if current_global_cancel_generation() != start_global_gen {
                        return Err(cancelled_error());
                    }
                    web_preview::set_active_preview_label(&found.label);
                    let mut out = json!({
                        "opened": true,
                        "label": found.label,
                        "url": url,
                        "title": doc.title,
                        "readyState": doc.ready_state,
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

    if milestone != OpenMilestone::Auto || matched_label.is_none() && reload_requested {
        return Err(open_timeout(timeout_ms));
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

    Err(CollabError::new(
        codes::INVALID_STATE,
        format!("等待目标标签页超时（{timeout_ms}ms），请检查工作区与已打开的标签页"),
    ))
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
    let fallback_url = web_preview::webview_tracked_url(wv);
    (fallback_url, String::new(), String::new(), false)
}

fn navigation_timeout(timeout_ms: u64) -> CollabError {
    CollabError::state(format!("操作已派发，等待新文档超时（{timeout_ms}ms），已停止后续操作"))
        .with_details(json!({"stopRetry":true,"stopBatch":true}))
}

// Do not accept the outgoing document, even if it has become complete while
// the server is preparing the response. A key survives fragment/SPA changes.
async fn wait_for_action_document(
    wv: &tauri::Webview,
    label: &str,
    source: &str,
    prev_finished: u64,
    timeout_ms: u64,
    start_gen: u64,
    mut doc: OpenDocument,
) -> CResult<OpenDocument> {
    let prev_seq = web_preview::page_load_seq(label);
    let started = Instant::now();
    loop {
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        if let Some(err) = web_preview::last_load_error_since(label, prev_seq) {
            return Err(load_error_collab_error(&err));
        }
        let elapsed = started.elapsed().as_millis() as u64;
        let finished = web_preview::last_page_load_finished_ms(label) > prev_finished;
        let replaced = if !source.is_empty() && !doc.document_key.is_empty() {
            doc.document_key != source
        } else {
            finished
        };
        if replaced && doc.reached(OpenMilestone::Auto, !finished, elapsed) {
            return Ok(doc);
        }
        if elapsed >= timeout_ms {
            return Err(navigation_timeout(timeout_ms));
        }
        let remaining = Duration::from_millis(timeout_ms - elapsed);
        if replaced {
            wait_open_milestone_or_event(wv, label, OpenMilestone::Auto, prev_seq, start_gen, remaining).await;
        } else {
            web_preview::wait_state_change_or_timeout(
                remaining.min(Duration::from_millis(WAIT_POLL_INTERVAL_MS)),
            )
            .await;
        }
        doc = read_open_document(wv).await;
    }
}

/// 当 click / fill --enter / press Enter 触发 `target="_blank"` 或 `window.open` 开新标签页时，
/// 自动等待新标签页就绪并把新标签页的 `label` / `url` / `title` 返回给调用方，避免 AI 迷失在旧标签页。
async fn maybe_follow_new_tab(
    app: &AppHandle,
    source_label: &str,
    prev_nw_seq: u64,
    may_open_new_tab: bool,
    start_gen: u64,
    nav_timeout: u64,
    mut res: Value,
) -> CResult<Value> {
    if current_cancel_generation(source_label) != start_gen {
        return Err(cancelled_error());
    }
    let mut triggered = web_preview::current_new_window_seq(source_label) > prev_nw_seq;
    if !triggered && may_open_new_tab {
        let probe_deadline = Instant::now() + Duration::from_millis(180);
        while Instant::now() < probe_deadline {
            if current_cancel_generation(source_label) != start_gen {
                return Err(cancelled_error());
            }
            if web_preview::current_new_window_seq(source_label) > prev_nw_seq {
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
    let deadline = started + Duration::from_millis(nav_timeout);
    while Instant::now() < deadline {
        if current_cancel_generation(source_label) != start_gen {
            return Err(cancelled_error());
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if let Some((label, loading)) = web_preview::new_window_candidate(source_label, prev_nw_seq) {
            if let Ok(wv) = web_preview::preview_webview_checked(app, &label) {
                let doc = read_open_document(&wv).await;
                if doc.reached(OpenMilestone::Auto, loading, elapsed_ms) {
                    if current_cancel_generation(source_label) != start_gen {
                        return Err(cancelled_error());
                    }
                    if doc.static_ready {
                        res["staticReady"] = json!(true);
                    }
                    web_preview::set_active_preview_label(&label);
                    if let Some(obj) = res.as_object_mut() {
                        obj.insert("openedNewTab".to_string(), json!(true));
                        obj.insert("previousLabel".to_string(), json!(source_label));
                        obj.insert("label".to_string(), json!(label));
                        obj.insert("url".to_string(), json!(doc.url));
                        obj.insert("title".to_string(), json!(doc.title));
                        obj.insert("readyState".to_string(), json!(doc.ready_state));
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

    Err(navigation_timeout(nav_timeout))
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
    if str_field(body, &["target", "selector", "from", "to", "container"]).is_some()
        || body.get("fields").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false)
    {
        default_ms
    } else {
        0
    }
}

// WKWebView can await a Promise directly. The one-shot callback carries
// either a serialized eval result or just a wakeup. No page-visible channel.
#[cfg(target_os = "macos")]
fn schedule_webkit_script(
    wv: &tauri::Webview,
    script: String,
    read_result: bool,
) -> Result<tokio::sync::oneshot::Receiver<Result<String, String>>, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;

    let (tx, rx) = tokio::sync::oneshot::channel();
    wv.with_webview(move |view| {
        if tx.is_closed() { return; }
        // SAFETY: Tauri calls this on the main thread with a WKWebView.
        // WebKit (macOS 11+) copies the completion block. No ObjC pointer
        // escapes the callback, including when Rust times out first.
        unsafe {
            let wk = view.inner() as *mut AnyObject;
            if wk.is_null() {
                return;
            }
            let world: *mut AnyObject = objc2::msg_send![objc2::class!(WKContentWorld), pageWorld];
            let source = NSString::from_str(&script);
            let sender = Mutex::new(Some(tx));
            let block = RcBlock::new(move |value: *mut AnyObject, error: *mut AnyObject| {
                if let Ok(mut guard) = sender.lock() {
                    if let Some(tx) = guard.take() {
                        if tx.is_closed() { return; }
                        let result = if !error.is_null() {
                            Err("页面脚本执行失败，请检查表达式或页面是否已跳转".to_owned())
                        } else if read_result {
                            value.as_ref()
                                .and_then(|obj| obj.downcast_ref::<NSString>())
                                .map(ToString::to_string)
                                .ok_or_else(|| "页面脚本未返回有效结果".to_owned())
                        } else {
                            Ok(String::new())
                        };
                        let _ = tx.send(result);
                    }
                }
            });
            let _: () = objc2::msg_send![wk,
                callAsyncJavaScript: &*source,
                arguments: std::ptr::null::<AnyObject>(),
                inFrame: std::ptr::null::<AnyObject>(),
                inContentWorld: world,
                completionHandler: &*block
            ];
        }
    }).map_err(|e| format!("调度页面脚本失败：{e}"))?;
    Ok(rx)
}

#[cfg(target_os = "macos")]
async fn wait_for_dom_signal_cancellable(
    wv: &tauri::Webview,
    label: &str,
    start_gen: u64,
    delay: Duration,
    mut options: Value,
) -> bool {
    let deadline = tokio::time::Instant::now() + delay;
    let prev_seq = web_preview::page_load_seq(label);
    options["ms"] = json!(delay.as_millis());
    let script = format!("return await window.__wiseAuto.waitForSignal({options});");
    let Ok(mut rx) = schedule_webkit_script(wv, script, false) else {
        while tokio::time::Instant::now() < deadline {
            if current_cancel_generation(label) != start_gen {
                return true;
            }
            let tick = (deadline - tokio::time::Instant::now()).min(Duration::from_millis(25));
            web_preview::wait_state_change_or_timeout(tick).await;
        }
        return current_cancel_generation(label) != start_gen;
    };
    loop {
        if current_cancel_generation(label) != start_gen {
            return true;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        let tick = (deadline - now).min(Duration::from_millis(25));
        tokio::select! {
            _ = &mut rx => return current_cancel_generation(label) != start_gen,
            _ = web_preview::wait_state_change_or_timeout(tick) => {
                if current_cancel_generation(label) != start_gen {
                    return true;
                }
                if web_preview::page_load_seq(label) != prev_seq {
                    return false;
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
async fn wait_for_dom_signal_cancellable(
    _: &tauri::Webview,
    label: &str,
    start_gen: u64,
    delay: Duration,
    _: Value,
) -> bool {
    let deadline = tokio::time::Instant::now() + delay;
    while tokio::time::Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return true;
        }
        let tick = (deadline - tokio::time::Instant::now()).min(Duration::from_millis(25));
        tokio::time::sleep(tick).await;
    }
    current_cancel_generation(label) != start_gen
}

#[cfg(target_os = "macos")]
async fn wait_for_dom_signal(wv: &tauri::Webview, delay: Duration, mut options: Value) {
    let deadline = tokio::time::Instant::now() + delay;
    options["ms"] = json!(delay.as_millis());
    let script = format!("return await window.__wiseAuto.waitForSignal({options});");
    if let Ok(rx) = schedule_webkit_script(wv, script, false) {
        if matches!(tokio::time::timeout_at(deadline, rx).await, Ok(Ok(Ok(_)))) {
            return;
        }
    }
    // A navigation can destroy the context while the promise is pending.
    tokio::time::sleep_until(deadline).await;
}

#[cfg(not(target_os = "macos"))]
async fn wait_for_dom_signal(_: &tauri::Webview, delay: Duration, _: Value) {
    tokio::time::sleep(delay).await;
}

#[cfg(target_os = "macos")]
async fn evaluate_expression(
    wv: &tauri::Webview,
    label: &str,
    expr: &str,
    timeout_ms: u64,
) -> CResult<Value> {
    let start_gen = current_cancel_generation(label);
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    // Evaluate exactly once, including expressions with top-level await.
    // The page timer releases the WebKit completion block even for a
    // never-settling promise. The independent host deadline also covers
    // suspended tabs, a destroyed JS context and throttled page timers.
    let script = format!(r#"
        let timer;
        try {{
          const value = (async function() {{ return (
            {expr}
          ); }}).call(window);
          const result = await Promise.race([value, new Promise((_, reject) => {{
            timer = setTimeout(() => reject(new Error('异步脚本执行超时')), {timeout_ms});
          }})]);
          return JSON.stringify({{ok:true,done:true,result:result === undefined ? null : result}});
        }} catch (e) {{
          return JSON.stringify({{ok:false,stopRetry:true,error:String(e && e.message || e)}});
        }} finally {{ clearTimeout(timer); }}
    "#);
    let mut rx = schedule_webkit_script(wv, script, true)
        .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
    loop {
        // Poll only the local cancellation flag. Do not send another
        // evaluation to a page whose first request may already have run.
        let next = deadline.min(tokio::time::Instant::now() + Duration::from_millis(25));
        let reply = tokio::time::timeout_at(next, &mut rx).await;
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        if let Ok(reply) = reply {
            let raw = reply
                .map_err(|_| CollabError::new(codes::STORAGE_ERROR, "页面脚本回调通道异常关闭"))?
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            let value = unwrap_eval_json(&raw).map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            return check_runtime_ok(value, label);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(CollabError::new(codes::INVALID_STATE, format!("异步脚本执行超时（>{timeout_ms}ms）"))
                .with_details(json!({"stopRetry":true})));
        }
    }
}

#[cfg(not(target_os = "macos"))]
async fn evaluate_expression(
    wv: &tauri::Webview,
    label: &str,
    expr: &str,
    timeout_ms: u64,
) -> CResult<Value> {
    let job_id = format!("j{}", uuid::Uuid::new_v4().simple());
    let start_gen = current_cancel_generation(label);
    // Other WebViews cannot await a promise through eval_with_callback.
    // Poll a bounded receipt and ignore late completion after its lease.
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let async_prefix = if expr.contains("await") { "async " } else { "" };
    let launch_script = format!(r#"(function() {{
      try {{
        const value = ({async_prefix}function() {{ return (
          {expr}
        ); }}).call(window);
        if (!value || typeof value.then !== 'function')
          return JSON.stringify({{ok:true,result:value === undefined ? null : value}});
        const jobs = window.__wiseEvalJobs ||= {{}};
        const id = '{job_id}', job = jobs[id] = {{done:false}};
        job.timer = setTimeout(() => {{ if (jobs[id] === job) delete jobs[id]; }}, {timeout_ms} + 500);
        const finish = result => {{
          if (jobs[id] !== job) return;
          job.done = true;
          try {{ job.raw = JSON.stringify({{done:true,...result}}); }}
          catch (e) {{ job.raw = JSON.stringify({{done:true,ok:false,stopRetry:true,error:String(e)}}); }}
        }};
        Promise.resolve(value).then(
          v => finish({{ok:true,result:v === undefined ? null : v}}),
          e => finish({{ok:false,stopRetry:true,error:String(e && e.message || e)}})
        );
        return JSON.stringify({{pending:true}});
      }} catch (e) {{
        return JSON.stringify({{ok:false,stopRetry:true,error:String(e && e.message || e)}});
      }}
    }})()"#);
    let first = eval_webview_json(wv, &launch_script, timeout_ms)
        .await
        .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
    if first.get("pending").and_then(Value::as_bool) != Some(true) {
        return check_runtime_ok(first, label);
    }
    let poll_script = format!(r#"(function() {{
      const jobs = window.__wiseEvalJobs, job = jobs && jobs['{job_id}'];
      if (!job) return JSON.stringify({{done:true,ok:false,stopRetry:true,error:'异步脚本上下文已丢失（页面可能已跳转）'}});
      if (!job.done) return JSON.stringify({{done:false}});
      clearTimeout(job.timer);
      delete jobs['{job_id}'];
      return job.raw;
    }})()"#);
    let mut delay_ms = 4u64;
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
        let remaining = deadline.saturating_duration_since(Instant::now());
        tokio::time::sleep(remaining.min(Duration::from_millis(delay_ms))).await;
        delay_ms = (delay_ms * 2).min(30);
    }
    Err(CollabError::new(
        codes::INVALID_STATE,
        format!("异步脚本执行超时（>{timeout_ms}ms）"),
    ).with_details(json!({"stopRetry":true})))
}

#[derive(serde::Serialize)]
struct RuntimeAction<'a> {
    method: &'a str,
    args: &'a Value,
    scope: Option<&'a str>,
    #[serde(rename = "routeTarget", skip_serializing_if = "Option::is_none")]
    route_target: Option<&'a Value>,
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
    retry_scope: &mut Option<String>,
    route_target: Option<&Value>,
) -> CResult<Value> {
    let start_gen = current_cancel_generation(label);
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    let mut delay_ms = 12;
    let mut eval_timeout = timeout_ms;
    let mut continuation: Option<Value> = None;
    let mut partial_count = None;
    let mut viewport_deadline = None;
    // Reserve part of the original deadline for the popup itself. An unrelated
    // slow image must not prevent activation of an already initialized widget.
    let load_deadline = Instant::now() + Duration::from_millis((wait_ms * 2 / 3).min(1200));
    let loading_select = (method == "select" && wait_ms > 0).then(|| {
        let mut input = args.clone();
        input["awaitPopupLoad"] = json!(true);
        input
    });
    loop {
        // Only pre-dispatch misses may repeat the initial action. An opened
        // popup or partially filled form can only resume its own pending work.
        let (operation, payload) = match continuation.as_ref() {
            Some(input) => ("resumeInput", input),
            None if Instant::now() < load_deadline => (method, loading_select.as_ref().unwrap_or(args)),
            None => (method, args),
        };
        let request = RuntimeAction { method: operation, args: payload, scope: retry_scope.as_deref(), route_target };
        let mut result = call_runtime(wv, "runAction", &request, eval_timeout)
            .await
            .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
        // A late-mounted target can become identifiable after the first miss.
        if result["ok"] == false {
            if let Some(scope) = result["retryScope"].as_str() {
                *retry_scope = Some(scope.to_owned());
            }
        }
        if continuation.is_some() && result["ok"] == false {
            result["dispatched"] = json!(true);
            if let Some(count) = partial_count {
                if result["filledCount"].is_null() {
                    result["filledCount"] = json!(count);
                }
            }
        }
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        // The endpoints already exist. A provisional viewport is part of
        // preparing the gesture, even for optional steps with zero lookup
        // wait. Never let a geometry timeout silently advance to Save.
        if method == "drag" && result["awaitingViewport"] == true && retryable_target_miss(&result) {
            let end = *viewport_deadline.get_or_insert_with(||
                Instant::now() + Duration::from_millis(timeout_ms.min(240)));
            let cap = if cfg!(target_os = "macos") { 160 } else { 16 };
            let budget = end.saturating_duration_since(Instant::now());
            if !budget.is_zero() {
                wait_for_dom_signal(wv, budget.min(Duration::from_millis(cap)), json!({
                    "awaitingViewport":true, "retryScope":retry_scope.as_deref(),
                })).await;
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                if Instant::now() < end {
                    continue;
                }
            }
            return Ok(json!({"ok":false,"stopBatch":true,"stopRetry":true,
                "error":"视口持续变化，未开始拖拽，已停止后续操作"}));
        }
        let resume_id = pending_input_id(method, &result);
        if Instant::now() >= deadline || (resume_id.is_none() &&
            (continuation.is_some() || !retryable_target_miss(&result))) {
            return Ok(result);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let delay = remaining.min(Duration::from_millis(delay_ms));
        if result["awaitingLoad"] == true && loading_select.is_some() && Instant::now() < load_deadline {
            let budget = load_deadline.saturating_duration_since(Instant::now());
            if !budget.is_zero() {
                wait_for_dom_signal(wv, budget.min(Duration::from_millis(240)), json!({
                    "target":args["target"], "within":args["within"], "also":args["also"], "strict":args["strict"], "awaitingLoad":true,
                })).await;
            }
        } else if let Some(id) = resume_id {
            partial_count = result["filledCount"].as_u64();
            continuation = Some(json!({ "id": id, "args": args }));
            wait_for_dom_signal(wv, delay, json!({ "geometry": true })).await;
        } else if let Some(target) = str_field(args, &["target"]).filter(|_| {
            matches!(method, "click" | "hover" | "fill" | "select" | "scroll" | "press")
        }) {
            // A visible select may still be waiting for the desired option.
            let geometry = result["moving"] == true || result.get("obscuredBy").is_some()
                || method == "select";
            let signal_budget = if cfg!(target_os = "macos") {
                remaining.min(Duration::from_millis(240))
            } else {
                delay
            };
            let _ = wait_for_dom_signal_cancellable(wv, label, start_gen, signal_budget, json!({
                "target": target, "action": method, "geometry": geometry,
                "retryScope": retry_scope.as_deref(),
                "within": args["within"], "also": args["also"], "strict": args["strict"],
            })).await;
        } else {
            tokio::time::sleep(delay).await;
        }
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        if Instant::now() >= deadline {
            // A navigation can wake the last wait after its deadline. Never
            // dispatch again, but don't let an optional miss hide that change.
            if let Some(scope) = retry_scope.as_ref() {
                let mut check = call_runtime(wv, "checkScope", scope, eval_timeout.min(1000))
                    .await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                if check["pageChanged"] == true || check["stopBatch"] == true {
                    if let Some(count) = partial_count {
                        check["filledCount"] = json!(count);
                    }
                    return Ok(check);
                }
            }
            return Ok(result);
        }
        delay_ms = (delay_ms * 2).min(WAIT_POLL_INTERVAL_MS);
        eval_timeout = timeout_ms.min(2500);
    }
}

fn pending_input_id<'a>(method: &str, value: &'a Value) -> Option<&'a str> {
    if matches!(method, "fillForm" | "select") && value["ok"] == false && value["dispatched"] == true {
        return value["resumeId"].as_str().filter(|id| !id.is_empty() && id.len() <= 64);
    }
    None
}

fn retryable_target_miss(value: &Value) -> bool {
    value["dispatched"] != true && value["stopBatch"] != true && value["stopRetry"] != true
        && value["pageChanged"] != true && value.get("ok") == Some(&Value::Bool(false))
        && value.get("notFound") == Some(&Value::Bool(true))
}

// Load and popup notifications are shared by all tabs. Recheck the caller's
// own sequence numbers, so an unrelated tab cannot cut its probe short.
async fn wait_navigation_probe(
    wv: &tauri::Webview,
    label: &str,
    prev_nw_seq: Option<u64>,
    prev_seq: u64,
    start_gen: u64,
    activation: Option<u64>,
    probe_ms: u64,
) -> CResult<Option<String>> {
    let start = Instant::now();
    let mut deadline = start + Duration::from_millis(probe_ms);
    let mut signal: Option<tokio::sync::oneshot::Receiver<Result<String, String>>> = None;
    #[cfg(target_os = "macos")]
    if let Some(id) = activation {
        // Only a trigger that actually changed and named a panel can extend
        // the page-side wait. The host also bounds suspended WebViews.
        let script = format!("return await window.__wiseAuto.waitForActivation({id}, 60, 500);");
        signal = schedule_webkit_script(wv, script, true).ok();
        if signal.is_some() {
            deadline = start + Duration::from_millis(600);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (wv, activation);
    loop {
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        if web_preview::page_load_seq(label) != prev_seq ||
            prev_nw_seq.is_some_and(|seq| web_preview::current_new_window_seq(label) > seq) {
            return Ok(None);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(None);
        }
        let changed = web_preview::wait_state_change_or_timeout(remaining.min(Duration::from_millis(25)));
        if let Some(rx) = signal.as_mut() {
            tokio::select! {
                reply = rx => {
                    if let Ok(Ok(kind)) = reply {
                        if matches!(kind.as_str(), "ready" | "pending" | "quiet" | "interrupted" | "recycled") {
                            return Ok(Some(kind));
                        }
                    }
                    // A destroyed page, a stale receipt or a missing runtime
                    // falls back to the original deadline, never another click.
                    signal = None;
                    deadline = start + Duration::from_millis(probe_ms);
                }
                _ = changed => {}
            }
        } else {
            changed.await;
        }
    }
}

fn route_error(message: &str) -> CollabError {
    CollabError::state(message).with_details(json!({"stopRetry":true, "stopBatch":true}))
}

// A route change keeps the original document and its complete readyState.
// Wait for a content update on the observed route. Never release an action
// just because a polling deadline or a generic page-idle threshold elapsed.
async fn wait_for_action_route(
    wv: &tauri::Webview,
    label: &str,
    start_gen: u64,
    timeout_ms: u64,
    mut doc: OpenDocument,
) -> CResult<OpenDocument> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let origin = (doc.document_key.clone(), doc.route_seq, doc.url.clone());
    loop {
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        if doc.pending || doc.document_key != origin.0 || doc.route_seq != origin.1 || doc.url != origin.2
            || !matches!(doc.route_status.as_str(), "ready" | "waiting")
        {
            return Err(route_error("等待更新时页面再次切换，已停止后续操作，请重新读取页面"));
        }
        if doc.route_status == "ready" {
            return Ok(doc);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(route_error("地址已更改，但主内容未确认就绪，已停止后续操作"));
        }
        // WebKit observes mutations locally and wakes Rust only to recheck
        // the document or to bound cancellation latency on a suspended tab.
        #[cfg(target_os = "macos")]
        let signalled = {
            let budget = remaining.min(Duration::from_millis(160));
            let js = format!("return await window.__wiseProbe.waitRoute({});", budget.as_millis());
            if let Ok(rx) = schedule_webkit_script(wv, js, false) {
                matches!(tokio::time::timeout(budget + Duration::from_millis(10), rx).await, Ok(Ok(Ok(_))))
            } else { false }
        };
        #[cfg(not(target_os = "macos"))]
        let signalled = false;
        if !signalled {
            web_preview::wait_state_change_or_timeout(remaining.min(Duration::from_millis(16))).await;
        }
        doc = read_open_document(wv).await;
    }
}

/// 若同标签页点击/提交触发了整页导航、SPA 路由跳转（pushState/hash）或异步 window.open，
/// 自动等待目标页面达到可用态再返回，避免 `--snapshot` 或后续 batch 步骤读到旧页面，且不卡死 SPA 路由。
async fn maybe_wait_same_tab_nav(
    app: &AppHandle,
    wv: &tauri::Webview,
    label: &str,
    prev_nw_seq: Option<u64>,
    prev_seq: u64,
    prev_finished: u64,
    prev_url: &str,
    start_gen: u64,
    nav_timeout: u64,
    route_scope: &mut Option<String>,
    mut out: Value,
) -> CResult<Value> {
    if current_cancel_generation(label) != start_gen {
        return Err(cancelled_error());
    }
    let source = out.as_object_mut().and_then(|obj| obj.remove("sourceDocument"))
        .and_then(|key| key.as_str().map(str::to_owned)).unwrap_or_default();
    let activation = out.as_object_mut().and_then(|obj| obj.remove("activation")).and_then(|id| id.as_u64());
    if out.get("openedNewTab").and_then(Value::as_bool) == Some(true) {
        return Ok(out);
    }
    let mut seq_bumped = web_preview::page_load_seq(label) != prev_seq;
    let mut finished = web_preview::last_page_load_finished_ms(label) > prev_finished;
    let mut url_changed = out.get("url").and_then(Value::as_str).is_some_and(|u| u != prev_url)
        || web_preview::tracked_url_changed(wv, prev_url);
    let mut new_tab_triggered = prev_nw_seq.is_some_and(|seq| web_preview::current_new_window_seq(label) > seq);
    if !seq_bumped && !finished && !url_changed && !new_tab_triggered {
        // A synchronous toggle with no outstanding request only needs a turn
        // to deliver WebKit notifications. Preserve the full probe otherwise.
        let probe_ms = if out["localChange"] == true { 4 } else { 60 };
        let outcome = wait_navigation_probe(
            wv, label, prev_nw_seq, prev_seq, start_gen, activation, probe_ms,
        ).await?;
        if outcome.as_deref() == Some("recycled") {
            return Err(CollabError::state("点击后控件已切换记录，已停止后续操作")
                .with_details(json!({"stopRetry":true,"stopBatch":true})));
        }
        if outcome.as_deref() == Some("ready") {
            out["localChange"] = json!(true);
        } else if outcome.as_deref() == Some("pending") {
            out["panelPending"] = json!(true);
        }
        if current_cancel_generation(label) != start_gen {
            return Err(cancelled_error());
        }
        seq_bumped = web_preview::page_load_seq(label) != prev_seq;
        finished = web_preview::last_page_load_finished_ms(label) > prev_finished;
        url_changed = web_preview::tracked_url_changed(wv, prev_url);
        new_tab_triggered = prev_nw_seq.is_some_and(|seq| web_preview::current_new_window_seq(label) > seq);
    }
    if let Some(seq) = prev_nw_seq.filter(|_| new_tab_triggered) {
        return maybe_follow_new_tab(app, label, seq, false, start_gen, nav_timeout, out).await;
    }

    // One read replaces the old location.href fallback. WKWebView.url can
    // point at the pending destination before any of its markup is present.
    let doc = read_open_document(wv).await;
    if current_cancel_generation(label) != start_gen {
        return Err(cancelled_error());
    }
    if doc.url.is_empty() {
        return Err(CollabError::state("操作已派发，无法确认当前文档，已停止后续操作")
            .with_details(json!({"stopRetry":true,"stopBatch":true})));
    }
    let same_document = !source.is_empty() && doc.document_key == source;
    let changed_document = !source.is_empty() && !doc.document_key.is_empty() && !same_document;
    let route_changed = !doc.url.is_empty() && doc.url != prev_url;
    let provisional = doc.pending || (url_changed && !route_changed && !changed_document);
    // A previously outstanding image finishing can also bump page_load_seq.
    // It does not make a local click into a page navigation.
    let full_nav = provisional || changed_document || (!same_document && (seq_bumped || finished));
    if !full_nav && !route_changed && doc.route_status.is_empty() {
        return Ok(out);
    }
    let (url, title, ready) = if full_nav {
        let next = wait_for_action_document(wv, label, &source, prev_finished, nav_timeout, start_gen, doc).await?;
        if next.static_ready {
            out["staticReady"] = json!(true);
        }
        (next.url, next.title, next.ready_state)
    } else if !doc.route_status.is_empty() {
        let next = wait_for_action_route(wv, label, start_gen, nav_timeout, doc).await?;
        *route_scope = next.route_scope;
        out["spaNavigated"] = json!(true);
        (next.url, next.title, next.ready_state)
    } else {
        if wait_for_spa_content_settled(wv, label, start_gen, 1_200).await {
            return Err(cancelled_error());
        }
        let (url, title, ready, _) = read_basic_state(wv).await;
        out["spaNavigated"] = json!(true);
        (url, title, ready)
    };
    out["navigated"] = json!(true);
    out["url"] = json!(url);
    out["title"] = json!(title);
    out["readyState"] = json!(ready);
    Ok(out)
}

/// SPA 详情页/结果页快速内容就绪等待：避免刚跳完还处在骨架屏/加载态就截图或快照。
/// 以页面更新、在途请求和加载状态判断就绪，不按正文长度惩罚短页面。
/// macOS 上优先单次 IPC 事件驱动等待 `window.__wiseProbe.waitSpaSettled`，避免 16-50ms 轮询抖动。
async fn wait_for_spa_content_settled(
    wv: &tauri::Webview,
    label: &str,
    start_gen: u64,
    max_ms: u64,
) -> bool {
    let started = Instant::now();
    let deadline = started + Duration::from_millis(max_ms);
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "return await (window.__wiseProbe?.waitSpaSettled?.({max_ms}) ?? Promise.resolve(null));"
        );
        if let Ok(mut rx) = schedule_webkit_script(wv, script, false) {
            let tokio_deadline = tokio::time::Instant::now() + Duration::from_millis(max_ms);
            loop {
                if current_cancel_generation(label) != start_gen {
                    return true;
                }
                let now = tokio::time::Instant::now();
                if now >= tokio_deadline {
                    return false;
                }
                let tick = (tokio_deadline - now).min(Duration::from_millis(25));
                tokio::select! {
                    reply = &mut rx => {
                        if matches!(reply, Ok(Ok(_))) {
                            return current_cancel_generation(label) != start_gen;
                        }
                        break;
                    }
                    _ = web_preview::wait_state_change_or_timeout(tick) => {}
                }
            }
        }
    }
    while Instant::now() < deadline {
        if current_cancel_generation(label) != start_gen {
            return true;
        }
        if let Ok(val) = eval_webview_json(
            wv,
            r#"JSON.stringify((() => {
                const p = window.__wiseProbe;
                const body = document.body;
                const rendered = p?.lastRenderAt || 0;
                const nav = p?.lastNavAt || 0;
                return {
                    idle: !p?.getActiveInflight?.(),
                    busy: !!body?.querySelector('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])'),
                    content: !!body?.childElementCount && (rendered >= nav || !nav),
                    quiet: Date.now() - Math.max(rendered, nav),
                    ready: document.readyState === 'complete'
                };
            })())"#,
            800,
        )
        .await
        {
            let elapsed = started.elapsed().as_millis() as u64;
            if spa_content_ready(&val, elapsed) {
                return current_cancel_generation(label) != start_gen;
            }
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let interval = if started.elapsed().as_millis() < 100 { 16 } else { 50 };
        web_preview::wait_state_change_or_timeout(remaining.min(Duration::from_millis(interval))).await;
    }
    current_cancel_generation(label) != start_gen
}

fn spa_content_ready(probe: &Value, elapsed_ms: u64) -> bool {
    let idle = probe["idle"].as_bool().unwrap_or(false);
    let busy = probe["busy"].as_bool().unwrap_or(false);
    let rendered = probe["content"].as_bool().unwrap_or(false);
    let quiet = probe["quiet"].as_u64().unwrap_or(0);
    let complete = probe["ready"].as_bool().unwrap_or(false);
    (idle && !busy && quiet >= 32 && (rendered || (complete && elapsed_ms >= 120)))
        || (complete && elapsed_ms >= 700)
}

async fn maybe_attach_post_snapshot(
    app: &AppHandle,
    fallback_label: &str,
    body: &Value,
    start_gen: u64,
    already_waited: bool,
    mut out: Value,
) -> CResult<Value> {
    if current_cancel_generation(fallback_label) != start_gen {
        return Err(cancelled_error());
    }
    if let Some(obj) = out.as_object_mut() {
        obj.remove("sourceDocument");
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
        // Same-tab SPA transitions already settled before returning the action.
        if opened_new_tab || navigated {
            if out["spaNavigated"] != true && out["staticReady"] != true
                && wait_for_spa_content_settled(&target_wv, &target_label, target_gen, 1200).await {
                return Err(cancelled_error());
            }
        } else if !already_waited && !bool_field(body, &["noWait", "no_wait"], false) {
            tokio::time::sleep(Duration::from_millis(32)).await;
        }
        if current_cancel_generation(fallback_label) != start_gen || current_cancel_generation(&target_label) != target_gen {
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

fn supports_page_guard(action: &str) -> bool {
    matches!(action, "click" | "fill" | "type" | "fill-form" | "fillform" | "fill_form"
        | "select" | "press" | "key" | "hover" | "scroll" | "drag" | "highlight" | "upload" | "paste" | "wait")
}

fn parse_page_guard(token: &Value) -> CResult<(u64, &str)> {
    parse_page_token(token.as_str().unwrap_or_default())
}

fn parse_page_token(token: &str) -> CResult<(u64, &str)> {
    let Some((gen, scope)) = token.split_once(':') else {
        return Err(CollabError::invalid("ifPage 需要使用最近一次读取返回的 pageToken"));
    };
    // Retry suffixes (':...') are private to the action that allocated them.
    if scope.is_empty() || scope.len() > 128 || !scope.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/')) {
        return Err(CollabError::invalid("无效的页面标识，请重新读取页面"));
    }
    let generation = gen.parse::<u64>().map_err(|_| CollabError::invalid("无效的页面标识"))?;
    Ok((generation, scope))
}

fn supports_wait_guard(action: &str) -> bool {
    matches!(action, "click" | "hover" | "fill" | "type" | "select" | "press" | "key" | "paste")
}

fn parse_action_guard(body: &Value) -> CResult<Option<(u64, &str)>> {
    let Some(token) = body.get("ifWait") else {
        return body.get("ifPage").map(parse_page_guard).transpose();
    };
    let invalid = || CollabError::invalid("ifWait 需要使用等待返回的一次性 waitToken，并指定目标");
    let raw = token.as_str().ok_or_else(invalid)?;
    let (page, key) = raw.rsplit_once(":w").ok_or_else(invalid)?;
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) || str_field(body, &["target"]).is_none() {
        return Err(invalid());
    }
    let (generation, _) = parse_page_token(page)?;
    if body.get("ifPage").is_some_and(|p| p != page) {
        return Err(CollabError::invalid("ifWait 与 ifPage 对应的页面不一致"));
    }
    Ok(Some((generation, raw.split_once(':').ok_or_else(invalid)?.1)))
}

fn page_guard(body: &Value, generation: u64) -> CResult<Option<&str>> {
    let Some((expected, scope)) = parse_action_guard(body)? else { return Ok(None) };
    if expected != generation {
        return Err(CollabError::new(codes::INVALID_STATE, "页面已被接管或取消，请重新读取页面")
            .with_details(json!({"stopRetry":true, "stopBatch":true})));
    }
    Ok(Some(scope))
}

fn validate_wait_options(body: &Value) -> CResult<()> {
    let actionable = body["state"] == "actionable";
    let scoped = body.get("within").is_some() || body.get("also").is_some();
    if !scoped && !actionable && body.get("strict").is_none() {
        return Ok(());
    }
    let target = str_field(body, &["target"]).is_some();
    let text = str_field(body, &["text"]).is_some();
    if target == text || body.get("strict").is_some_and(|v| !v.is_boolean())
        || body.get("target").is_some() != target || body.get("text").is_some() != text || body.get("ms").is_some() || body.get("url").is_some()
        || body.get("fn").is_some() || body.get("condition").is_some()
        || body["load"] == true || body["idle"] == true || body["networkIdle"] == true
        || (actionable && (!target || body["negate"] == true))
        || (body.get("strict").is_some() && !target)
    {
        return Err(CollabError::invalid("区域等待需要指定唯一的 target 或 text，可点击等待仅支持 target"));
    }
    if scoped && (str_field(body, &["within"]).is_none()
        || (body.get("also").is_some() && str_field(body, &["also"]).is_none()))
    {
        return Err(CollabError::invalid("区域等待需要非空 within，also 需要第二个完整标签"));
    }
    Ok(())
}

// Fixed delays and idle soft-completion have no final DOM predicate. Never
// acknowledge either from an old observation or an unavailable document.
async fn validate_wait_page(
    wv: &tauri::Webview, label: &str, generation: u64, scope: Option<&str>,
) -> CResult<()> {
    if let Some(scope) = scope {
        let res = call_runtime(wv, "checkScope", &scope, 500).await
            .map_err(|_| CollabError::new(codes::INVALID_STATE, "无法确认等待页面，请重新读取页面")
                .with_details(json!({"stopRetry":true, "stopBatch":true})))?;
        check_runtime_ok(res, label)?;
    }
    if current_cancel_generation(label) != generation {
        return Err(cancelled_error());
    }
    Ok(())
}

async fn run_single_action(
    app: &AppHandle,
    label: &str,
    wv: &tauri::Webview,
    action: &str,
    body: &Value,
    default_auto_wait_ms: u64,
    retry_scope: &mut Option<String>,
    wait_binding: Option<&str>,
    handoff: &mut RouteHandoff,
) -> CResult<Value> {
    let start_gen = current_cancel_generation(label);
    if let Some(scope) = page_guard(body, start_gen)? {
        // An existing retry can have stronger element and record pins.
        if retry_scope.is_none() {
            *retry_scope = Some(scope.to_owned());
        }
    }
    let timeout_ms = u64_field(body, &["timeoutMs", "timeout"], DEFAULT_EVAL_TIMEOUT_MS)
        .clamp(500, 60_000);
    let auto_wait_ms = resolve_auto_wait_ms(body, default_auto_wait_ms);
    let nav_timeout = u64_field(body, &["timeoutMs", "timeout"], 6_000).clamp(500, 30_000);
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
                let mut fields = body.clone();
                if let Some(obj) = fields.as_object_mut() {
                    obj.remove("ifPage");
                }
                json!({ "fields": fields })
            };
            let has_submit = payload.get("submit").map(|v| match v {
                Value::Bool(b) => *b,
                Value::String(s) => !s.trim().is_empty(),
                _ => false,
            }).unwrap_or(false);
            let prev_nw_seq = if has_submit { web_preview::current_new_window_seq(label) } else { 0 };
            let prev_seq = if has_submit { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if has_submit { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if has_submit {
                web_preview::webview_tracked_url(wv)
            } else {
                String::new()
            };
            let form_wait = resolve_auto_wait_ms(&payload, default_auto_wait_ms);
            let res = call_runtime_with_auto_wait(wv, label, "fillForm", &payload, timeout_ms, form_wait, retry_scope, handoff.target.as_ref()).await?;
            let checked = check_runtime_ok(res, label)?;
            let settled = if has_submit && checked.get("submitted").and_then(Value::as_bool) == Some(true) {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, may_open, start_gen, nav_timeout, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, Some(prev_nw_seq), prev_seq, prev_finished, &prev_url, start_gen, nav_timeout, &mut handoff.scope, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, has_submit, settled).await
        }
        "snapshot" => {
            let res = call_runtime(wv, "snapshot", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "click" => {
            let no_wait = bool_field(body, &["noWait", "no_wait"], false);
            let prev_nw_seq = web_preview::current_new_window_seq(label);
            let prev_seq = web_preview::page_load_seq(label);
            let prev_finished = web_preview::last_page_load_finished_ms(label);
            let prev_url = if no_wait {
                String::new()
            } else {
                web_preview::webview_tracked_url(wv)
            };
            let force_native = bool_field(body, &["native"], false);
            let right = bool_field(body, &["right"], false);
            let double = bool_field(body, &["double"], false);

            let checked = if force_native {
                let mut dry_body = body.clone();
                if let Some(obj) = dry_body.as_object_mut() {
                    obj.insert("dryRun".to_string(), Value::Bool(true));
                    obj.insert("nativeProbe".into(), json!(cfg!(target_os = "macos")));
                }
                let res = call_runtime_with_auto_wait(wv, label, "click", &dry_body, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
                let mut located = check_runtime_ok(res, label)?;
                let x = located.get("x").and_then(Value::as_f64).ok_or_else(|| {
                    CollabError::new(codes::INVALID_STATE, "未能计算目标坐标以执行原生点击")
                })?;
                let y = located.get("y").and_then(Value::as_f64).ok_or_else(|| {
                    CollabError::new(codes::INVALID_STATE, "未能计算目标坐标以执行原生点击")
                })?;
                #[cfg(target_os = "macos")]
                let receipt = if !right && located["tag"] != "iframe" {
                    Some(located.as_object_mut().and_then(|o| o.remove("nativeReceipt"))
                        .and_then(|id| id.as_u64()).ok_or_else(|| native_click_error("无法核对原生点击目标"))?)
                } else { None };
                #[cfg(target_os = "macos")]
                if let Some(id) = receipt.filter(|_| located.as_object_mut()
                    .and_then(|o| o.remove("checkHover")) == Some(Value::Bool(true))) {
                    let expr = format!("window.__wiseAuto.checkNativeHover({id})");
                    let ready = native_hover_webview(wv, x, y).await.is_ok()
                        && evaluate_expression(wv, label, &expr, timeout_ms.min(1000)).await
                            .is_ok_and(|v| v["result"] == true);
                    if !ready {
                        let _ = wv.eval(format!("window.__wiseAuto?.discardNativeClick?.({id})"));
                        return Err(native_click_error("悬停换图后无法确认原落点，已停止点击"));
                    }
                }
                #[cfg(target_os = "macos")]
                let wait_down = receipt.filter(|_| !double && located.as_object_mut()
                    .and_then(|o| o.remove("waitDown")) == Some(Value::Bool(true)));
                #[cfg(not(target_os = "macos"))]
                let wait_down = None;
                if let Err(error) = native_click_webview(wv, x, y, right, double, start_gen, wait_down).await {
                    #[cfg(target_os = "macos")]
                    if let Some(id) = receipt {
                        let _ = wv.eval(format!("window.__wiseAuto?.discardNativeClick?.({id})"));
                    }
                    return Err(native_click_error(&error));
                }
                #[cfg(target_os = "macos")]
                if let Some(id) = receipt {
                    confirm_native_click(wv, label, start_gen, prev_seq, id, timeout_ms, &mut located).await?;
                }
                if let Some(obj) = located.as_object_mut() {
                    obj.insert("native".to_string(), Value::Bool(true));
                }
                located
            } else {
                let mut res = call_runtime_with_auto_wait(wv, label, "click", body, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
                if let Some(id) = res.get("pendingFocus").and_then(Value::as_u64) {
                    let expr = format!("window.__wiseAuto.finishFocus({id})");
                    let mut reply = evaluate_expression(wv, label, &expr, timeout_ms.min(1000)).await
                        .map_err(|_| native_click_error("聚焦状态未能确认，请重新读取页面"))?;
                    res = reply["result"].take();
                    if !res["ok"].is_boolean() || current_cancel_generation(label) != start_gen {
                        return Err(native_click_error("聚焦期间页面已变化或用户已接管"));
                    }
                }
                let mut clicked = check_runtime_ok(res, label)?;
                // 命中跨域 <iframe> 时自动无缝回退为 AppKit 原生点击（isTrusted=true + 跨源穿透）
                if clicked.get("crossOriginIframe").and_then(Value::as_bool) == Some(true) {
                    if let (Some(x), Some(y)) = (
                        clicked.get("x").and_then(Value::as_f64),
                        clicked.get("y").and_then(Value::as_f64),
                    ) {
                        native_click_webview(wv, x, y, right, double, start_gen, None)
                            .await
                            .map_err(|e| native_click_error(&e))?;
                        if let Some(obj) = clicked.as_object_mut() {
                            obj.insert("native".to_string(), Value::Bool(true));
                            obj.insert("nativeFallback".to_string(), Value::Bool(true));
                        }
                    }
                }
                clicked
            };
            if no_wait {
                return maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await;
            }
            let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
            let followed = maybe_follow_new_tab(app, label, prev_nw_seq, may_open, start_gen, nav_timeout, checked).await?;
            let settled = maybe_wait_same_tab_nav(app, wv, label, Some(prev_nw_seq), prev_seq, prev_finished, &prev_url, start_gen, nav_timeout, &mut handoff.scope, followed).await?;
            maybe_attach_post_snapshot(app, label, body, start_gen, true, settled).await
        }
        "fill" => {
            let enter = bool_field(body, &["enter"], false);
            let prev_nw_seq = if enter { web_preview::current_new_window_seq(label) } else { 0 };
            let prev_seq = if enter { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if enter { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if enter { web_preview::webview_tracked_url(wv) } else { String::new() };
            let res = call_runtime_with_auto_wait(wv, label, "fill", body, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
            let checked = check_runtime_ok(res, label)?;
            let settled = if enter {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, may_open, start_gen, nav_timeout, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, Some(prev_nw_seq), prev_seq, prev_finished, &prev_url, start_gen, nav_timeout, &mut handoff.scope, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, enter, settled).await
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
            let res = call_runtime_with_auto_wait(wv, label, "fill", &patched, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await
        }
        "select" => {
            let res = call_runtime_with_auto_wait(wv, label, "select", body, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await
        }
        "press" | "key" => {
            let raw_key = str_field(body, &["key"])
                .ok_or_else(|| CollabError::invalid("press 需要 key 参数"))?;
            let is_enter = raw_key.eq_ignore_ascii_case("enter")
                || raw_key.eq_ignore_ascii_case("return");
            let force_native = bool_field(body, &["native"], false);
            let prev_nw_seq = if is_enter { web_preview::current_new_window_seq(label) } else { 0 };
            let prev_seq = if is_enter { web_preview::page_load_seq(label) } else { 0 };
            let prev_finished = if is_enter { web_preview::last_page_load_finished_ms(label) } else { 0 };
            let prev_url = if is_enter {
                web_preview::webview_tracked_url(wv)
            } else {
                String::new()
            };
            let checked = if force_native {
                let mut dry_body = body.clone();
                if let Some(obj) = dry_body.as_object_mut() {
                    obj.insert("dryRun".to_string(), Value::Bool(true));
                }
                let mut meta_out = if str_field(body, &["target"]).is_some() || body.get("ifPage").is_some() || handoff.target.is_some() {
                    let res = call_runtime_with_auto_wait(wv, label, "press", &dry_body, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
                    check_runtime_ok(res, label)?
                } else {
                    json!({ "ok": true, "label": label, "key": raw_key })
                };
                if is_enter && meta_out["sourceDocument"].is_null() {
                    meta_out["sourceDocument"] = eval_webview_json(wv,
                        "(() => {const p = window.__wiseProbe; p?.armRoute?.(); return JSON.stringify(p?.documentKey || '')})()",
                        500,
                    ).await.map_err(|_| CollabError::state("无法确认按键目标文档"))?;
                    if current_cancel_generation(label) != start_gen {
                        return Err(cancelled_error());
                    }
                }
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
                let res = call_runtime_with_auto_wait(wv, label, "press", body, timeout_ms, auto_wait_ms, retry_scope, handoff.target.as_ref()).await?;
                check_runtime_ok(res, label)?
            };
            let settled = if is_enter {
                let may_open = checked.get("mayOpenNewTab").and_then(Value::as_bool).unwrap_or(false);
                let followed = maybe_follow_new_tab(app, label, prev_nw_seq, may_open, start_gen, nav_timeout, checked).await?;
                maybe_wait_same_tab_nav(app, wv, label, Some(prev_nw_seq), prev_seq, prev_finished, &prev_url, start_gen, nav_timeout, &mut handoff.scope, followed).await?
            } else {
                checked
            };
            maybe_attach_post_snapshot(app, label, body, start_gen, is_enter, settled).await
        }
        "hover" => {
            // Resolve once. WebKit can silently drop a mouse move when the
            // window is inactive. Confirm delivery before any JS fallback.
            let mut args = body.clone();
            args["nativeProbe"] = json!(cfg!(target_os = "macos"));
            let res = call_runtime_with_auto_wait(wv, label, "hover", &args, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            let mut checked = check_runtime_ok(res, label)?;
            if let (Some(id), Some(x), Some(y)) = (
                checked["id"].as_str(), checked["x"].as_f64(), checked["y"].as_f64(),
            ) {
                let _ = native_hover_webview(wv, x, y).await;
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                let delivered = call_runtime(wv, "finishHover", &json!({"id":id}), timeout_ms).await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
                checked = check_runtime_ok(delivered, label)?;
            }
            if bool_field(body, &["snapshot"], false) {
                let id = checked["hoverId"].take();
                let status = checked["hoverStatus"].take();
                if let Some(obj) = checked.as_object_mut() {
                    obj.remove("hoverId");
                    obj.remove("hoverStatus");
                }
                let args = json!({"hoverId":id});
                if status != "ready" && status != "stale" && !bool_field(body, &["noWait","no_wait"], false) {
                    let cap = if cfg!(target_os = "macos") && status == "pending" { 350 } else { 32 };
                    wait_for_dom_signal(wv, Duration::from_millis(timeout_ms.min(cap)), args.clone()).await;
                }
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                let snap = call_runtime(wv, "hoverSnapshot", &args, 4000).await
                    .map_err(|e| CollabError::state(e).with_details(json!({"stopRetry":true,"stopBatch":true})))?;
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                if snap["ok"] == false {
                    return Err(CollabError::state("悬停目标或页面已变化，请重新读取页面")
                        .with_details(json!({"stopRetry":true,"stopBatch":true})));
                }
                if snap["panelPending"] == true {
                    checked["panelPending"] = json!(true);
                }
                checked["snapshot"] = snap;
                return Ok(checked);
            }
            maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await
        }
        "scroll" => {
            let mut res = call_runtime_with_auto_wait(wv, label, "scroll", body, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            let smooth = res["scrolling"] == true;
            let deadline = Instant::now() + Duration::from_millis(timeout_ms.min(2000));
            while res["scrolling"] == true {
                // WebKit watches the scroller in-process. The host retains a
                // bounded timeout in case a tab is suspended or navigated.
                let interval = if cfg!(target_os = "macos") { 240 } else { 25 };
                let delay = deadline.saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(interval));
                let id = res["scrollId"].as_u64().ok_or_else(|| CollabError::state("滚动缺少标识"))?;
                let progress = json!({"scroll":true,"scrollId":id,"scrollScope":res["scrollScope"]});
                wait_for_dom_signal(wv, delay, progress.clone()).await;
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                if Instant::now() >= deadline {
                    clear_webview_fx(app, label);
                    return Err(CollabError::state(if body.get("index").is_some() { "未在限定时间内确认目标行" } else { "平滑滚动未在限定时间内停止" })
                        .with_details(json!({"stopRetry":true,"stopBatch":true})));
                }
                res = call_runtime(wv, "scrollProgress", &progress, 500)
                    .await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e)
                        .with_details(json!({"stopRetry":true,"stopBatch":true})))?;
            }
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, smooth, checked).await
        }
        "drag" => {
            // Once down has fired the only permitted follow-up is a progress
            // check on this same gesture. Never restart after a lost receipt.
            let mut res = call_runtime_with_auto_wait(wv, label, "drag", body, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            let deadline = Instant::now() + Duration::from_millis(timeout_ms.min(4_000));
            while res["dragging"] == true {
                let id = res["dragId"].as_u64().ok_or_else(|| CollabError::state("拖拽缺少标识"))?;
                let args = json!({ "dragId": id });
                let remaining = deadline.saturating_duration_since(Instant::now());
                let probe = if cfg!(target_os = "macos") { 180 } else { 16 };
                if res["ready"] != true {
                    wait_for_dom_signal(wv, remaining.min(Duration::from_millis(probe)), args.clone()).await;
                }
                if current_cancel_generation(label) != start_gen {
                    return Err(cancelled_error());
                }
                if Instant::now() >= deadline {
                    clear_webview_fx(app, label);
                    return Err(CollabError::state("拖拽已超时，请检查页面状态")
                        .with_details(json!({"stopRetry":true,"stopBatch":true})));
                }
                res = call_runtime(wv, "dragProgress", &args, 750).await
                    .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e)
                        .with_details(json!({"stopRetry":true,"stopBatch":true})))?;
            }
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await
        }
        "find" | "locate" => {
            let res = call_runtime(wv, "find", body, timeout_ms)
                .await
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
            check_runtime_ok(res, label)
        }
        "highlight" => {
            let res = call_runtime_with_auto_wait(wv, label, "highlight", body, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            check_runtime_ok(res, label)
        }
        "upload" => {
            let payload = build_upload_payload(body)?;
            let res = call_runtime_with_auto_wait(wv, label, "upload", &payload, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            check_runtime_ok(res, label)
        }
        "paste" => {
            let mut payload = json!({});
            if let Some(target) = str_field(body, &["target", "selector"]) {
                payload["target"] = json!(target);
            }
            for key in ["within", "also", "strict"] {
                if let Some(value) = body.get(key) {
                    payload[key] = value.clone();
                }
            }
            // Clipboard whitespace is content, including a whitespace-only selection.
            for (key, names) in [("html", &["html"][..]), ("text", &["text", "value"][..])] {
                if let Some(data) = names.iter().find_map(|name| {
                    body.get(*name).and_then(Value::as_str).filter(|s| !s.is_empty())
                }) {
                    payload[key] = json!(data);
                }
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
            let res = call_runtime_with_auto_wait(wv, label, "paste", &payload, timeout_ms, auto_wait_ms, retry_scope, None).await?;
            let checked = check_runtime_ok(res, label)?;
            maybe_attach_post_snapshot(app, label, body, start_gen, false, checked).await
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
            evaluate_expression(wv, label, expr, timeout_ms).await
        }
        "wait" => {
            validate_wait_options(body)?;
            let scope = retry_scope.as_deref();
            if let Some(ms) = body.get("ms").and_then(Value::as_u64) {
                let clamped = ms.min(30_000);
                let deadline = Instant::now() + Duration::from_millis(clamped);
                loop {
                    validate_wait_page(wv, label, start_gen, scope).await?;
                    let remain = deadline.saturating_duration_since(Instant::now());
                    if remain.is_zero() { break; }
                    let delay = remain.min(Duration::from_millis(60));
                    if let Some(scope) = scope {
                        wait_for_dom_signal(wv, delay, json!({"waitScope":scope,"scopeOnly":true})).await;
                    } else {
                        tokio::time::sleep(delay).await;
                    }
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
            let condition_id = str_field(body, &["fn", "condition"])
                .map(|_| NEXT_WAIT_CONDITION.fetch_add(1, Ordering::Relaxed).to_string());
            let mut check_body = body.clone();
            let options = check_body.as_object_mut().ok_or_else(|| CollabError::invalid("等待参数无效"))?;
            options.insert("waitScope".into(), json!(scope));
            options.insert("waitBinding".into(), json!(wait_binding));
            if let Some(id) = &condition_id {
                options.insert("conditionId".into(), json!(id));
            }
            while Instant::now() < deadline {
                if current_cancel_generation(label) != start_gen {
                    return Err(CollabError::new(
                        codes::INVALID_STATE,
                        "用户已接管内置浏览器控制权",
                    ));
                }
                let mut interval = WAIT_POLL_INTERVAL_MS;
                if is_idle_wait {
                    let obj = check_body.as_object_mut().ok_or_else(|| CollabError::invalid("等待参数无效"))?;
                    obj.insert("elapsedMs".to_string(), json!(started.elapsed().as_millis() as u64));
                }
                let budget = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
                if let Ok(res) = call_runtime(wv, "checkWait", &check_body, budget.clamp(1, 2000)).await {
                    if current_cancel_generation(label) != start_gen {
                        return Err(cancelled_error());
                    }
                    if let Some(message) = res["invalid"].as_str() {
                        return Err(CollabError::invalid(message));
                    }
                    if res["ok"] == false {
                        return check_runtime_ok(res, label);
                    }
                    if let Some(token) = res["retryScope"].as_str() {
                        if retry_scope.as_deref() != Some(token) {
                            *retry_scope = Some(token.to_owned());
                            check_body["waitScope"] = json!(token);
                        }
                    }
                    if let Some(next) = res["nextCheckMs"].as_u64() {
                        interval = next.clamp(1, WAIT_POLL_INTERVAL_MS);
                    }
                    if res.get("userCancelled").and_then(Value::as_bool) == Some(true) {
                        bump_cancel_generation(label);
                        web_preview::emit_automation_state(app, label, false, "idle", None);
                        return Err(cancelled_error());
                    }
                    if let Some(rs) = res.get("readyState").and_then(Value::as_str) {
                        last_ready_state = rs.to_string();
                    }
                    if res.get("done").and_then(Value::as_bool) == Some(true) {
                        let mut outcome = json!({
                            "waited": true,
                            "settled": true,
                            "label": label,
                            "elapsedMs": started.elapsed().as_millis() as u64,
                        });
                        if wait_binding == Some("receipt") {
                            let token = res["waitToken"].as_str().ok_or_else(|| {
                                CollabError::new(codes::INVALID_STATE, "无法确认等待目标，请重新读取页面")
                            })?;
                            outcome["waitToken"] = json!(format!("{start_gen}:{token}"));
                        }
                        return Ok(outcome);
                    }
                }
                let scope = retry_scope.as_deref();
                let remaining = deadline.saturating_duration_since(Instant::now());
                let max_slice = if cfg!(target_os = "macos") && !is_idle_wait {
                    SIGNAL_WAIT_SLICE_MS
                } else {
                    interval
                };
                let delay = remaining.min(Duration::from_millis(max_slice));
                if !is_idle_wait && condition_id.is_some() {
                    let _ = wait_for_dom_signal_cancellable(wv, label, start_gen, delay, json!({"conditionId":condition_id,"waitScope":scope})).await;
                } else if !is_idle_wait && (body.get("target").is_some()
                    || body.get("text").is_some() || body.get("url").is_some() || body["load"] == true) {
                    let _ = wait_for_dom_signal_cancellable(wv, label, start_gen, delay, json!({
                        "target": body["target"],
                        "text": body["text"],
                        "url": body["url"],
                        "load": body["load"],
                        "within": body["within"],
                        "also": body["also"],
                        "strict": body["strict"],
                        "actionable": body["state"] == "actionable",
                        "hidden": body["state"] == "hidden" || body["negate"] == true,
                        "waitScope": scope,
                    })).await;
                } else if let Some(scope) = scope {
                    let _ = wait_for_dom_signal_cancellable(wv, label, start_gen, delay, json!({"waitScope":scope,"scopeOnly":true})).await;
                } else {
                    tokio::time::sleep(remaining.min(Duration::from_millis(interval))).await;
                }
            }
            validate_wait_page(wv, label, start_gen, retry_scope.as_deref()).await?;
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
            let wait = bool_field(body, &["wait"], true);
            let source = if wait { read_open_document(wv).await.document_key } else { String::new() };
            if current_cancel_generation(label) != start_gen {
                return Err(cancelled_error());
            }
            let prev_seq = web_preview::page_load_seq(label);
            let prev_finished = web_preview::last_page_load_finished_ms(label);
            let prev_url = web_preview::webview_tracked_url(wv);
            let js = match action {
                "back" if wait => "window.__wiseProbe?.armRoute?.(); history.back()",
                "forward" if wait => "window.__wiseProbe?.armRoute?.(); history.forward()",
                "back" => "history.back()",
                "forward" => "history.forward()",
                _ => "location.reload()",
            };
            wv.eval(js)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e.to_string()))?;
            let mut out = json!({ "ok": true, "label": label, "action": action });
            if wait {
                if action == "reload" {
                    let doc = wait_for_action_document(wv, label, &source, prev_finished,
                        nav_timeout, start_gen, read_open_document(wv).await).await?;
                    if doc.static_ready { out["staticReady"] = json!(true); }
                    let (url, title, ready) = (doc.url, doc.title, doc.ready_state);
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("navigated".to_string(), json!(true));
                        obj.insert("url".to_string(), json!(url));
                        obj.insert("title".to_string(), json!(title));
                        obj.insert("readyState".to_string(), json!(ready));
                    }
                } else {
                    out["sourceDocument"] = json!(source);
                    out = maybe_wait_same_tab_nav(app, wv, label, None, prev_seq, prev_finished, &prev_url, start_gen, nav_timeout, &mut handoff.scope, out).await?;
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
            maybe_attach_post_snapshot(app, label, body, start_gen, wait, out).await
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
            let url = web_preview::webview_tracked_url(wv);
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
        let mut error = CollabError::new(codes::INVALID_STATE, msg);
        // Expose only the write count, never form values. The batch runner
        // can retry an unmounted form but cannot replay its input handlers.
        if res["pageChanged"] == true {
            let mut details = json!({ "stopRetry":true, "pageChanged":true });
            if let Some(count) = res["filledCount"].as_u64().filter(|n| *n > 0) {
                details["filledCount"] = json!(count);
            }
            error = error.with_details(details);
        } else if res["stopBatch"] == true {
            let mut details = json!({ "stopRetry":true, "stopBatch":true });
            if res["ambiguous"] == true && res["suggestions"].is_array() {
                details["suggestions"] = res["suggestions"].clone();
            }
            if let Some(count) = res["filledCount"].as_u64().filter(|n| *n > 0) {
                details["filledCount"] = json!(count);
            }
            error = error.with_details(details);
        } else if let Some(count) = res["filledCount"].as_u64().filter(|n| *n > 0) {
            error = error.with_details(json!({ "filledCount": count }));
        } else if res["ambiguous"] == true && res["suggestions"].is_array() {
            error = error.with_details(json!({"stopRetry":true,"suggestions":res["suggestions"]}));
        } else if res["ambiguous"] == true || res["dispatched"] == true || res["stopRetry"] == true {
            error = error.with_details(json!({ "stopRetry": true }));
        }
        return Err(error);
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
        || action_tab_arg(action, step_body).is_some()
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
        "fill" | "type" => !bool_field(step_body, &["enter"], false),
        "click" => bool_field(step_body, &["noWait", "no_wait"], false)
            && !bool_field(step_body, &["focusOnly"], false)
            && !bool_field(step_body, &["native"], false),
        "select" | "highlight" => true,
        "scroll" => step_body.get("index").is_none() && step_body.get("column").is_none()
            && !bool_field(step_body, &["smooth"], false),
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

// Only a locator travels to the page. Keep future input values and
// credentials out of the navigation request and pins out of public results.
#[derive(Default)]
struct RouteHandoff {
    target: Option<Value>,
    scope: Option<String>,
}

fn route_target(action: &str, body: &Value, label: &str, next: Option<&(String, Value)>) -> Option<Value> {
    let navigates = match action {
        "click" => !bool_field(body, &["noWait", "no_wait"], false),
        "fill" => body["enter"] == true,
        "press" | "key" => str_field(body, &["key"]).is_some_and(|key|
            key.eq_ignore_ascii_case("enter") || key.eq_ignore_ascii_case("return")),
        "fill-form" | "fillform" | "fill_form" => body.get("submit").is_some(),
        _ => false,
    };
    let (next_action, args) = next?;
    if !navigates || !supports_wait_guard(next_action)
        || action_tab_arg(next_action, args).is_some_and(|tab| tab != label)
        || args.get("ifWait").is_some() || args.get("ifPage").is_some()
        || str_field(args, &["target"])?.starts_with('@')
        || str_field(args, &["within"]).is_some_and(|s| s.starts_with('@'))
    {
        return None;
    }
    let mut locator = json!({});
    for key in ["target", "within", "also", "strict"] {
        if let Some(value) = args.get(key) {
            locator[key] = value.clone();
        }
    }
    Some(locator)
}

// A batch can hand off an identity to the immediately following action.
// Never infer a record across a tab change, a different page constraint,
// or two different region selectors. No internal token is exposed to callers.
fn wait_binding(wait: &Value, next: Option<&(String, Value)>) -> Option<&'static str> {
    let (action, args) = next?;
    if !supports_wait_guard(action) || args.get("ifWait").is_some()
        || action_tab_arg(action, args).is_some_and(|tab| Some(tab) != target_tab_arg(wait))
        || (args.get("ifPage").is_some() && args["ifPage"] != wait["ifPage"])
        || args["within"] != wait["within"] || args["also"] != wait["also"]
    {
        return None;
    }
    let scoped = wait.get("within").is_some();
    if !scoped && wait["state"] != "actionable" {
        return None;
    }
    if wait["state"] != "hidden" && wait["negate"] != true
        && wait["target"].is_string() && wait["target"] == args["target"]
    {
        Some("target")
    } else {
        scoped.then_some("region")
    }
}

fn indexed_alias_field(args: &Value) -> Option<&'static str> {
    if matches!(args["within"].as_str(), Some("@row" | "@cell")) {
        Some("within")
    } else if args["target"] == "@cell" {
        Some("target")
    } else {
        None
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
    let mut normalized_steps: Vec<(String, Value)> = steps
        .iter()
        .map(normalize_batch_step)
        .collect::<CResult<Vec<_>>>()?;

    // Validate the whole plan before the first write. An unsupported
    // operation must never silently discard an explicit page constraint.
    if let Some(token) = body.get("ifWait") {
        let first = &mut normalized_steps[0].1;
        if first.get("ifWait").is_some_and(|own| own != token) {
            return Err(CollabError::invalid("批处理首步与整体 ifWait 不一致"));
        }
        first["ifWait"] = token.clone();
    }
    for (i, (action, args)) in normalized_steps.iter().enumerate() {
        let Some(field) = indexed_alias_field(args) else { continue };
        let supported = if args["target"] == "@cell" {
            action == "click" && args.get("within").is_none()
        } else {
            matches!(action.as_str(), "click" | "fill" | "type" | "select" | "hover" | "highlight" | "wait" | "snapshot" | "find")
        };
        if !supported || i == 0 || normalized_steps[i-1].0 != "scroll"
            || (args[field] == "@cell") != normalized_steps[i-1].1.get("column").is_some()
            || normalized_steps[i-1].1.get("index").is_none() || action_tab_arg(action, args).is_some()
        {
            return Err(CollabError::invalid("@row 或 @cell 必须紧跟对应的行或单元格定位，请沿用当前标签页"));
        }
    }
    for (action, args) in &mut normalized_steps {
        if args.get("ifWait").is_some() && !supports_wait_guard(action) {
            return Err(CollabError::invalid("ifWait 仅支持指定目标的控件操作"));
        }
        if action == "wait" {
            validate_wait_options(args)?;
        }
        if let Some(expected) = body.get("ifPage") {
            // Reads may separate guarded writes. Do not refresh the plan's
            // original page implicitly, even if a read observes a new route.
            if matches!(action.as_str(), "snapshot" | "find" | "locate" | "inspect" | "extract" | "get" | "assert")
                && args.get("ifPage").is_none()
            {
                continue;
            }
            if args.get("ifPage").is_some_and(|own| own != expected) {
                return Err(CollabError::invalid("批处理步骤与整体 ifPage 不一致"));
            }
            args["ifPage"] = expected.clone();
        }
        if args.get("ifPage").is_some() || args.get("ifWait").is_some() {
            if !supports_page_guard(action) {
                return Err(CollabError::invalid("ifPage 仅适用于页面操作，请核对批处理步骤"));
            }
            parse_action_guard(args)?;
        }
    }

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
    let mut fallback_scope = None;
    let mut previous_indexed_ref: Option<String> = None;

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
        // Consume an indexed receipt once, in this batch and on this tab only.
        let receipt = previous_indexed_ref.take();
        if let Some(field) = indexed_alias_field(&normalized_steps[idx].1) {
            let Some(reference) = receipt else {
                return Err(CollabError::invalid("未获得有效的行或单元格引用"));
            };
            normalized_steps[idx].1[field] = json!(reference);
        }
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
            // A timed-out navigation can still commit after the next step
            // starts. Never send a dependent action to an unconfirmed page.
            let nav_res = nav_res.and_then(|val| {
                if val["timedOutWaitingLoad"] == true {
                    Err(open_timeout(step_started.elapsed().as_millis() as u64))
                } else {
                    Ok(val)
                }
            });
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
                    let stop = err.details.as_ref().is_some_and(|d| d["stopBatch"] == true);
                    if is_optional && !stop {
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
                        if stop || !continue_on_error {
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
            action_tab_arg(action, step_body).or(current_tab.as_deref()),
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
                let mut js_steps: Vec<Value> = (idx..end)
                    .map(|k| prepare_dom_batch_step(&normalized_steps[k].0, &normalized_steps[k].1))
                    .collect();
                let batch_res = {
                    let _tab_lock = tab_execution_lock(&label).lock_owned().await;
                    if tracked_gen.as_ref().is_some_and(|(_, gen)| current_cancel_generation(&label) != *gen) {
                        return Err(cancelled_error());
                    }
                    // Keep guarded batches on the one-IPC path. The runtime
                    // checks each scope immediately before its own dispatch.
                    let generation = current_cancel_generation(&label);
                    for (step, (_, args)) in js_steps.iter_mut().zip(&normalized_steps[idx..end]) {
                        if let Some(scope) = page_guard(args, generation)? {
                            step["scope"] = json!(scope);
                        }
                    }
                    if let Some(scope) = fallback_scope.take() {
                        js_steps[0]["scope"] = json!(scope);
                    }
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
                let sub_results = batch_res["results"].as_array().filter(|items| {
                    !items.is_empty() && items.len() <= end - idx
                        && (items.len() == end - idx || items.last().is_some_and(|v| v["ok"] == false))
                }).ok_or_else(|| CollabError::new(codes::INVALID_STATE, "页面批处理返回不完整，已停止以避免重复操作"))?;
                let mut stopped = false;
                let mut fallback_idx: Option<usize> = None;
                for (offset, item) in sub_results.iter().enumerate() {
                    let step_idx = idx + offset;
                    let step_act = &normalized_steps[step_idx].0;
                    if item.get("ok").and_then(Value::as_bool) == Some(false) {
                        if item["needsNative"] == true || item["needsHost"] == true || (retryable_target_miss(item)
                            && resolve_auto_wait_ms(&normalized_steps[step_idx].1, DEFAULT_BATCH_AUTO_WAIT_MS) > 0)
                        {
                            // Resume at this step only, without replaying completed actions.
                            fallback_scope = batch_res["retryScope"].as_str().map(str::to_owned);
                            fallback_idx = Some(step_idx);
                            break;
                        }
                        all_ok = false;
                        let err_msg = item
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("页面操作失败");
                        let mut failure = json!({
                            "index": step_idx,
                            "action": step_act,
                            "ok": false,
                            "error": err_msg,
                        });
                        if let Some(suggestions) = item.get("suggestions").filter(|v| v.is_array()) {
                            failure["suggestions"] = suggestions.clone();
                        }
                        results.push(failure);
                        if !continue_on_error || item["pageChanged"] == true || item["stopBatch"] == true {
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
        // Retain the same scope across both batched DOM fallback and explicit
        // retries. A successful step starts a new scope, including navigation.
        let mut retry_scope = fallback_scope.take();
        let mut handoff = RouteHandoff {
            target: route_target(action, step_body, &label, normalized_steps.get(idx + 1)),
            scope: None,
        };
        let binding = if action == "wait" {
            wait_binding(step_body, normalized_steps.get(idx + 1))
        } else {
            None
        };
        let mut attempts_used = 0usize;
        let step_outcome = loop {
            let attempt_res = {
                let _tab_lock = tab_execution_lock(&label).lock_owned().await;
                if tracked_gen.as_ref().is_some_and(|(_, gen)| current_cancel_generation(&label) != *gen) {
                    return Err(cancelled_error());
                }
                run_single_action(app, &label, &wv, action, step_body, step_auto_wait, &mut retry_scope, binding, &mut handoff).await
            };
            match attempt_res {
                Ok(val) => break Ok(val),
                Err(err) => {
                    let cancelled = current_global_cancel_generation() != start_global_gen
                        || tracked_gen
                            .as_ref()
                            .map(|(l, g)| current_cancel_generation(l) != *g)
                            .unwrap_or(false);
                    let stop_retry = err.details.as_ref().is_some_and(|d| {
                        d.get("filledCount").is_some() || d["stopRetry"] == true
                    });
                    // Cancellation is terminal even for the last optional
                    // step: there may be no next iteration to detect it.
                    if cancelled {
                        break Err(err.with_details(json!({"stopRetry":true, "stopBatch":true})));
                    }
                    if action == "drag" || stop_retry
                        || err.code == codes::STORAGE_ERROR || attempts_used >= max_retries
                    {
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
                if action == "scroll" {
                    let field = if step_body.get("column").is_some() { "cellRef" } else { "rowRef" };
                    previous_indexed_ref = val.get(field).and_then(Value::as_str).map(str::to_owned);
                }
                if binding.is_some() {
                    fallback_scope = retry_scope.take();
                } else if handoff.target.is_some() {
                    fallback_scope = handoff.scope.take();
                }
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
                let settled = val["spaNavigated"] == true || val["staticReady"] == true || val.get("snapshot").is_some();
                if (opened_new_tab || navigated) && !settled && idx + 1 < total {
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
                let stop_batch = err.details.as_ref().is_some_and(|d| d["pageChanged"] == true || d["stopBatch"] == true);
                let skipped = is_optional && !stop_batch;
                let mut failure = json!({
                    "index": idx,
                    "action": action,
                    "ok": skipped,
                    "elapsedMs": step_started.elapsed().as_millis() as u64,
                    "error": err.message,
                });
                if let Some(suggestions) = err.details.as_ref().and_then(|d| d.get("suggestions")) {
                    failure["suggestions"] = suggestions.clone();
                }
                if skipped {
                    failure["skipped"] = json!(true);
                    failure["optional"] = json!(true);
                } else {
                    all_ok = false;
                }
                results.push(failure);
                if !skipped && (!continue_on_error || stop_batch) {
                    break;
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
            if let Ok(final_out) = maybe_attach_post_snapshot(app, lbl, body, snap_gen, false, out.clone()).await {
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
    if body.get("ifWait").is_some() && sub != "batch" && !supports_wait_guard(sub) {
        return Err(CollabError::invalid("ifWait 仅支持指定目标的控件操作"));
    }
    if body.get("ifPage").is_some() && sub != "batch" && !supports_page_guard(sub) {
        return Err(CollabError::invalid("此命令不支持 ifPage，请使用页面操作或重新检查页面"));
    }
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
            revoke_webview_actions(app, &label);
            web_preview::emit_automation_state(app, &label, false, "idle", None);
            let _ = web_preview::web_preview_focus(app.clone(), label.clone());
            Ok(json!({ "cancelled": true, "label": label, "generation": gen }))
        }
        _ => {
            let label = web_preview::resolve_target_preview_label(app, action_tab_arg(sub, &body))
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
            let wv = web_preview::preview_webview_checked(app, &label)
                .map_err(|e| CollabError::new(codes::NOT_FOUND, e))?;
            let gen = current_cancel_generation(&label);
            let _tab_lock = tab_execution_lock(&label).lock_owned().await;
            if current_cancel_generation(&label) != gen {
                return Err(cancelled_error());
            }
            let detail = describe_action_detail(sub, &body);
            let _guard = AutomationSessionGuard::start(app, &label, sub, detail.as_deref());
            let binding = (sub == "wait" && (body.get("within").is_some() || body["state"] == "actionable"))
                .then_some("receipt");
            run_single_action(app, &label, &wv, sub, &body, DEFAULT_AUTO_WAIT_MS, &mut None, binding, &mut RouteHandoff::default()).await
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
    revoke_webview_actions(&app, &resolved);
    web_preview::emit_automation_state(&app, &resolved, false, "idle", None);
    let _ = web_preview::web_preview_focus(app, resolved);
    Ok(gen)
}

#[allow(dead_code)]
pub fn cancel_all_automations(app: &AppHandle) -> u64 {
    let gen = bump_global_cancel_generation();
    for tab in web_preview::list_preview_tabs(app) {
        bump_cancel_generation(&tab.label);
        revoke_webview_actions(app, &tab.label);
        web_preview::emit_automation_state(app, &tab.label, false, "idle", None);
    }
    gen
}

/// 仅中止归属指定主工作区窗口的内置浏览器 AI 自动操作，避免多开窗口互相打断。
pub fn cancel_automations_for_window(app: &AppHandle, window_label: &str) -> u64 {
    let mut last_gen = 0u64;
    for tab in web_preview::list_preview_tabs(app) {
        if tab.window_label != window_label {
            continue;
        }
        last_gen = bump_cancel_generation(&tab.label);
        revoke_webview_actions(app, &tab.label);
        web_preview::emit_automation_state(app, &tab.label, false, "idle", None);
    }
    last_gen
}

/// Tauri 前端 IPC 命令：会话取消或关闭时仅中止当前窗口内内置浏览器 AI 自动操作并清除浮层，不抢占焦点。
#[tauri::command]
pub fn web_preview_cancel_all_automation(
    app: AppHandle,
    window: tauri::Window,
) -> Result<u64, String> {
    Ok(cancel_automations_for_window(&app, window.label()))
}

fn append_page_token(buf: &mut String, value: &Value) {
    if let Some(token) = value.get("pageToken").and_then(Value::as_str) {
        buf.push_str(&format!("pageToken={token}\n"));
    }
}

fn append_snapshot_compact(buf: &mut String, snap: &Value) {
    append_page_token(buf, snap);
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

// Serialize page text as data, never as a shell command.
fn append_region_suggestions(out: &mut String, value: &Value) {
    if let Some(choices) = value.get("suggestions").and_then(Value::as_array).filter(|a| !a.is_empty()) {
        out.push_str("[候选区域] 请根据任务核对后选择 ");
        out.push_str(&json!(&choices[..choices.len().min(6)]).to_string());
        out.push('\n');
    }
}

fn compact_action_error(err: &CollabError) -> String {
    let mut line = format!("[error] {}: {}\n", err.code, err.message);
    if let Some(details) = &err.details {
        append_region_suggestions(&mut line, details);
    }
    line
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
                append_page_token(&mut out, cards);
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
            append_page_token(&mut out, val);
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
            if val["focusOnly"] == true {
                head.push_str(if val["focused"] == true { " [仅聚焦]" } else { " [已收到焦点，随后失焦]" });
            } else if val.get("nativeFallback").and_then(Value::as_bool) == Some(true) {
                head.push_str(" [native-iframe]");
            } else if val.get("native").and_then(Value::as_bool) == Some(true) {
                head.push_str(" [native]");
            }
            if sub == "click" && val["panelPending"] == true {
                head.push_str(" [已点击，关联面板尚未就绪，请等待目标出现或消失]");
            }
            if let Some(mode) = val["hoverMode"].as_str().filter(|_| sub == "hover") {
                head.push_str(&format!(" [{mode}]"));
                if val["panelPending"] == true {
                    head.push_str(" [已悬停，关联面板尚未就绪，请等待目标出现]");
                }
                if val["partialStyles"] == true {
                    head.push_str(" [部分样式不可访问]");
                }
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
                if let (Some(index), Some(reference)) = (val["rowIndex"].as_u64(), val["rowRef"].as_str()) {
                    head.push_str(&format!(" row={index} {reference} {}", val["rowText"].as_str().unwrap_or("")));
                }
                if let (Some(i), Some(j), Some(reference)) =
                    (val["rowIndex"].as_u64(), val["columnIndex"].as_u64(), val["cellRef"].as_str())
                {
                    head.push_str(&format!(" cell={i},{j} {reference} {}", val["cellText"].as_str().unwrap_or("")));
                }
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
                    append_region_suggestions(&mut out, st);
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
            append_page_token(&mut out, val);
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
                    out.push_str(&format!("{r} [{role}] \"{name}\" ({x},{y})"));
                    if let Some(context) = m.get("context") {
                        out.push_str(&format!(" context={context}"));
                    }
                    out.push('\n');
                }
            }
            out
        }
        "wait" => {
            let ms = val.get("elapsedMs").or_else(|| val.get("ms")).and_then(Value::as_u64).unwrap_or(0);
            let settled = val.get("settled").and_then(Value::as_bool).unwrap_or(true);
            out.push_str(&format!("[ok] wait ({ms}ms, settled={settled}, tab={label})\n"));
            if let Some(token) = val["waitToken"].as_str() {
                out.push_str(&format!("waitToken={token}\n"));
            }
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
        "drag" if val.get("placement").is_some() => {
            let side = match val["placement"].as_str() {
                Some("before") => "前面",
                Some("after") => "后面",
                Some("left") => "左侧",
                Some("right") => "右侧",
                _ => "指定位置",
            };
            let status = if val["placementVerified"] == true { "已核对顺序" } else { "仅定位，未核对顺序" };
            let duration = val["durationMs"].as_u64().unwrap_or(0);
            out.push_str(&format!("[ok] drag 目标{side} [{status}] ({duration}ms, tab={label})\n"));
            if let Some(snap) = val.get("snapshot") {
                append_snapshot_compact(&mut out, snap);
            }
            out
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
            let text = compact_action_error(&err);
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
    let within = json!({
        "type": "string",
        "description": "Unique CSS container, @eN, or exact visible text in row=ID, item=Name, dialog=Title, group=Label or css=.card >> text=Name. Duplicate regions are rejected."
    });
    let also = json!({
        "type": "string",
        "description": "Require a second exact visible label in the same text-matched region."
    });
    let mut tools = json!([
        {
            "name": "wise_web_open",
            "description": "Open a URL in Wise's built-in browser (reuses active blank tab, waitUntil defaults to auto, domcontentloaded waits through deferred scripts, load waits through load handlers). Pass snapshot=true to return viewport @eN refs + excerpt in one call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "snapshot": { "type": "boolean", "default": true },
                    "waitUntil": { "type": "string", "enum": ["auto", "domcontentloaded", "load"] },
                    "timeoutMs": { "type": "integer", "minimum": 500, "maximum": 60000 },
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
            "description": "Read interactive @eN refs and a short excerpt. References are scoped to this document. Diff compares the last snapshot with matching filters and scope.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": { "type": "string" },
                    "selector": { "type": "string" },
                    "within": within,
                    "also": also,
                    "viewport": { "type": "boolean" },
                    "diff": { "type": "boolean" },
                    "maxNodes": { "type": "integer" },
                    "includeHrefs": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_find",
            "description": "Find live controls by name, role or tag. Returns refs and viewport coordinates. With viewport=true returns only the visible portion. Use context=true to distinguish similar controls by exact visible row, item, dialog or group labels.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "context": { "type": "boolean", "description": "Include verified within/also locators when available for the first 20 matches in unscoped searches." },
                    "role": { "type": "string" },
                    "tag": { "type": "string" },
                    "within": within,
                    "also": also,
                    "viewport": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 1 },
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
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Reject equally ranked matches. Defaults to true for semantic or scoped targets. Set false only to intentionally choose the first match." },
                    "target": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "native": { "type": "boolean", "description": "Use macOS AppKit native mouse event (isTrusted=true; no cursor hijack)" },
                    "focusOnly": { "type": "boolean", "description": "Focus a target without mouse events. Check focused before typing. Cannot combine with native, force, right or double." },
                    "force": { "type": "boolean", "description": "Bypass actionability checks for a synthetic click. Native clicks still require a hit." },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 30000 },
                    "timeoutMs": { "type": "integer", "minimum": 500, "maximum": 30000, "description": "Timeout for script evaluation and for following a navigation, per phase." },
                    "noWait": { "type": "boolean", "description": "For known local controls only. Skip readiness retries and navigation following." },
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
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Reject equally ranked matches. Defaults to true for semantic or scoped targets. Set false only to intentionally choose the first match." },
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
            "description": "Fill fields by label, placeholder, @eN or name. Resumes delayed fields without replaying completed inputs. Follows navigation on submit.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fields": { "type": "object" },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 30000 },
                    "submit": { "description": "True requires a unique submit button owned by the filled form. Use a target selector string to choose explicitly." },
                    "html": { "type": "boolean" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                },
                "required": ["fields"]
            }
        },
        {
            "name": "wise_web_drag",
            "description": "Drag between visible refs or selectors. Follows layout shifts of the same target, checks identity and hit position before release. Verify the resulting UI before repeating a gesture.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "from": { "type": "string" }, "to": { "type": "string" },
                    "mode": { "type": "string", "enum": ["drag","pointer"], "description": "Use pointer for drawing, sortable rows or mouse-driven controls without HTML drag events." },
                    "placement": { "type": "string", "enum": ["before","after","left","right"], "description": "Reorder siblings. Verify adjacent DOM order for before/after or horizontal position for left/right. A failed verification stops the batch." },
                    "aimOnly": { "type": "boolean", "description": "Aim at the requested side without requiring a DOM reorder. Only for placement gestures on custom surfaces." },
                    "dx": { "type": "number", "description": "Horizontal CSS pixel displacement instead of to." },
                    "dy": { "type": "number", "description": "Vertical CSS pixel displacement instead of to." },
                    "smooth": { "type": "boolean", "description": "Animate visible gestures by default. Use false for immediate dispatch." },
                    "durationMs": { "type": "integer", "minimum": 0, "maximum": 3000 },
                    "steps": { "type": "integer", "minimum": 2, "maximum": 180, "description": "Omit to sample once per animation frame. Set only when an exact move count is required." },
                    "snapshot": { "type": "boolean" }, "tab": { "type": "string" }
                },
                "required": ["from"],
                "anyOf": [{"required":["to"]},{"required":["dx"]},{"required":["dy"]}]
            }
        },
        {
            "name": "wise_web_scroll",
            "description": "Scroll the page, a container, or a target into view. Instant by default. Smooth mode checks the final position and stops if the target is replaced or the user takes over.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "direction": { "type": "string", "enum": ["down", "up", "top", "bottom", "left", "right"] },
                    "amount": { "type": "integer" },
                    "column": { "type": "integer", "minimum": 1, "description": "With index, seek one grid cell by explicit one-based aria-colindex. Returns cellRef instead of rowRef. Use within: @cell in the next batch step." },
                    "index": { "type": "integer", "minimum": 1, "description": "Seek a one-based aria-rowindex or aria-posinset in a unique vertical container. Omit direction, amount, target and smooth. Returns rowRef for within, or use within: @row in the next batch step." },
                    "container": { "type": "string" },
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Require a unique match. Defaults to true for semantic targets." },
                    "smooth": { "type": "boolean" },
                    "target": { "type": "string" },
                    "snapshot": { "type": "boolean" },
                    "tab": { "type": "string" }
                }
            }
        },
        {
            "name": "wise_web_batch",
            "description": "Execute a chained sequence of browser steps in ONE request (supports open/search/click/fill/fill-form/select/hover/press/scroll/drag/wait/assert/switch/close and object shorthands like {\"wait\":{\"idle\":true}}). Coalesces consecutive pure-DOM steps with automatic notFound retry, supports per-step optional=true, retries (0-3), and delayMs, serializes per-tab execution, follows new tabs & SPA routes, and attaches a recovery snapshot on failure by default.",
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
            "description": "Select a unique native or ARIA listbox option. For native multiple selects pass an array to replace the selection (empty clears it).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Reject equally ranked matches. Defaults to true for semantic or scoped targets. Set false only to intentionally choose the first match." },
                    "target": { "type": "string" },
                    "value": { "oneOf": [{ "type": "string" }, { "type": "array", "items": { "type": "string" }}] },
                    "by": { "type": "string", "enum": ["auto", "value", "label", "index"], "description": "Use index for a zero-based position; value and label require exact matches." },
                    "waitMs": { "type": "integer", "minimum": 0 },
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
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean" },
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
            "description": "Hover over an element. Verify native hover first, then simulate pointer events and readable CSS hover rules if necessary. With snapshot, briefly wait for the linked panel. If panelPending, wait for the menu item before clicking.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Reject equally ranked matches. Defaults to true for semantic or scoped targets. Set false only to intentionally choose the first match." },
                    "target": { "type": "string" },
                    "snapshot": { "type": "boolean" },
                    "noWait": { "type": "boolean", "description": "Capture an immediate snapshot without waiting for menu content." },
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
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean", "description": "Reject ambiguous targets. Defaults to true for actionable waits." },
                    "state": { "type": "string", "enum": ["visible", "hidden", "actionable"], "description": "actionable checks the current viewport for an unobstructed, enabled target without clicking, scrolling or focusing." },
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
                    "within": within,
                    "also": also,
                    "strict": { "type": "boolean" },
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
    ]);
    for tool in tools.as_array_mut().expect("tool array") {
        let action = tool["name"].as_str().unwrap_or("").trim_start_matches("wise_web_");
        let accepts_wait = action == "batch" || supports_wait_guard(action);
        if action == "batch" || supports_page_guard(action) {
            tool["inputSchema"]["properties"]["ifPage"] = json!({
                "type":"string",
                "description":"Use the pageToken returned by inspect, find or extract. Stop if the document, route or user control changed. For batch, use DOM actions with optional reads."
            });
        }
        if accepts_wait {
            tool["inputSchema"]["properties"]["ifWait"] = json!({
                "type":"string",
                "description":"Single-use waitToken from a scoped or actionable wait. Repeat the region and visible target locators. For batch this guards the first step."
            });
        }
    }
    tools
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
                "wise_web_find" => "web.find",
                "wise_web_extract" => "web.extract",
                "wise_web_click" => "web.click",
                "wise_web_fill" => "web.fill",
                "wise_web_fill_form" => "web.fill-form",
                "wise_web_drag" => "web.drag",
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
                        "content": [{ "type": "text", "text": compact_action_error(&err).trim_end() }]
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
    fn web_native_dispatch_checks_physical_buttons_queue_and_cancellation() {
        assert!(native_dispatch_check(false, Duration::ZERO, 0).is_ok());
        for mask in [1, 2, 3, 4, 16] {
            assert!(native_dispatch_check(false, Duration::ZERO, mask).is_err());
        }
        assert!(native_dispatch_check(true, Duration::ZERO, 0).is_err());
        assert!(native_dispatch_check(false, Duration::from_millis(201), 0).is_err());
        assert_eq!(native_click_error("未确认").details, Some(json!({"stopRetry":true,"stopBatch":true})));
    }

    #[test]
    fn web_wait_guards_only_accept_public_receipts_on_the_same_page() {
        let page = "7:ab.cd.ef/2/0/1";
        let token = format!("{page}:w{}", "af".repeat(16));
        let body = json!({"target":"#save","ifPage":page,"ifWait":token});
        assert_eq!(page_guard(&body, 7).unwrap(), Some(&token[2..]));
        assert!(page_guard(&body, 8).is_err());
        assert!(parse_page_guard(&json!(token)).is_err());
        assert!(parse_action_guard(&json!({"ifWait":token})).is_err());
        assert!(parse_action_guard(&json!({"target":"#save","ifWait":token,"ifPage":"7:other"})).is_err());
        for bad in [json!(null),json!("7:doc:1"),json!("7:doc:w01"),json!(format!("{page}:1:w{}", "a".repeat(32)))] {
            assert!(parse_action_guard(&json!({"target":"#save","ifWait":bad})).is_err());
        }
        assert!(format_compact_text("wait", &json!({"waitToken":token})).contains(&format!("waitToken={token}")));
        for tool in mcp_tools_list().as_array().unwrap() {
            let action = tool["name"].as_str().unwrap().trim_start_matches("wise_web_");
            assert_eq!(tool["inputSchema"]["properties"]["ifWait"].is_object(),
                action == "batch" || supports_wait_guard(action), "{action}");
        }
    }

    #[test]
    fn web_page_guards_check_generation_and_reject_internal_retry_pins() {
        let body = json!({"ifPage":"7:ab.cd.ef/2/0/1"});
        assert_eq!(page_guard(&body, 7).unwrap(), Some("ab.cd.ef/2/0/1"));
        assert_eq!(page_guard(&json!({}), 7).unwrap(), None);
        let err = page_guard(&body, 8).unwrap_err();
        assert_eq!(err.details, Some(json!({"stopRetry":true,"stopBatch":true})));
        for token in [json!(""), json!(null), json!("7:ab.cd.ef/2/0/1:45"), json!("x:scope"), json!("1:")] {
            assert!(parse_page_guard(&token).is_err());
        }
        let tools = mcp_tools_list();
        for tool in tools.as_array().unwrap() {
            let name = tool["name"].as_str().unwrap();
            let guarded = matches!(name, "wise_web_click" | "wise_web_fill" | "wise_web_fill_form"
                | "wise_web_select" | "wise_web_press" | "wise_web_hover" | "wise_web_scroll"
                | "wise_web_drag" | "wise_web_upload" | "wise_web_paste" | "wise_web_batch" | "wise_web_wait");
            assert_eq!(tool["inputSchema"]["properties"]["ifPage"].is_object(), guarded, "{name}");
        }
        for action in ["find", "inspect", "extract"] {
            assert!(format_compact_text(action, &json!({"pageToken":body["ifPage"]})).contains("pageToken=7:ab.cd.ef/2/0/1"));
        }
    }

    #[test]
    fn web_scroll_takeover_preserves_batch_stop_and_drops_private_payload() {
        let stopped = check_runtime_ok(json!({
            "ok": false, "dispatched": true, "stopBatch": true, "target": "private"
        }), "scroll-test").unwrap_err();
        assert_eq!(stopped.details, Some(json!({"stopRetry":true, "stopBatch":true})));
    }

    #[test]
    fn failed_form_marks_partial_writes_without_leaking_values() {
        let partial = check_runtime_ok(json!({
            "ok": false, "filledCount": 1, "filled": [{"value":"private"}]
        }), "form-test").unwrap_err();
        assert_eq!(partial.details, Some(json!({"filledCount": 1})));
        let changed = check_runtime_ok(json!({
            "ok": false, "pageChanged": true, "filledCount": 2, "filled": [{"value":"private"}]
        }), "form-test").unwrap_err();
        assert_eq!(changed.details, Some(json!({"stopRetry":true,"pageChanged":true,"filledCount":2})));
        let recycled = check_runtime_ok(json!({
            "ok": false, "stopBatch": true, "filledCount": 1, "filled": [{"value":"private"}]
        }), "form-test").unwrap_err();
        assert_eq!(recycled.details, Some(json!({"stopRetry":true,"stopBatch":true,"filledCount":1})));
        let missing = check_runtime_ok(json!({"ok":false, "filledCount":0}), "form-test").unwrap_err();
        assert!(missing.details.is_none());
    }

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
    fn requested_page_matching_distinguishes_routes_and_bare_hosts() {
        assert!(matches_requested_page("https://www.google.com/search?q=1", "google.com"));
        assert!(!matches_requested_page("https://example.com/search?q=1", "google.com"));
        assert!(matches_requested_page("http://localhost:5173/dashboard", "localhost:5173"));
        assert!(matches_requested_page("https://EXAMPLE.com/", "https://example.com"));
        assert!(!matches_requested_page("https://example.com/a", "https://example.com/b"));
        assert!(!matches_requested_page("https://example.com/a?sku=A", "https://example.com/a?sku=a"));
        assert!(!matches_requested_page("http://localhost:5174/", "localhost:5173"));
        assert!(!matches_requested_page("https://example.com/?next=google.com", "google.com"));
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
    fn unconfirmed_route_is_terminal_even_for_optional_actions() {
        let error = route_error("未确认");
        assert_eq!(error.details, Some(json!({"stopRetry":true,"stopBatch":true})));
        let doc: OpenDocument = serde_json::from_value(json!({
            "routeSeq": 42, "routeStatus": "waiting", "readyState": "complete"
        })).unwrap();
        assert_eq!(doc.route_seq, 42);
        assert_eq!(doc.route_status, "waiting");
    }

    #[test]
    fn outgoing_document_never_satisfies_a_navigation() {
        let page = OpenDocument {
            url: "https://example.test/".into(),
            ready_state: "complete".into(),
            has_body: true,
            dom_ready: true,
            load_ready: true,
            static_ready: true,
            pending: true,
            ..Default::default()
        };
        for stage in [OpenMilestone::Auto, OpenMilestone::DomContentLoaded, OpenMilestone::Load] {
            assert!(!page.reached(stage, false, 6000));
        }
        let error = navigation_timeout(500);
        assert_eq!(error.details, Some(json!({"stopRetry":true,"stopBatch":true})));
    }

    #[test]
    fn open_requires_the_requested_document_and_milestone() {
        let mut page = OpenDocument {
            url: "https://example.test/docs".into(),
            document_key: "first".into(),
            ready_state: "interactive".into(),
            has_body: true,
            ..Default::default()
        };
        assert!(!page.reached(OpenMilestone::Auto, true, 800));
        assert!(!page.reached(OpenMilestone::DomContentLoaded, true, 800));
        page.dom_ready = true;
        assert!(page.reached(OpenMilestone::DomContentLoaded, true, 20));
        assert!(!page.reached(OpenMilestone::Auto, true, 20));
        page.static_ready = true;
        assert!(page.reached(OpenMilestone::Auto, true, 20));
        page.ready_state = "complete".into();
        assert!(!page.reached(OpenMilestone::Load, false, 800));
        page.load_ready = true;
        assert!(page.reached(OpenMilestone::Load, false, 800));
        assert!(!page.replaced(&page, &page.url, true));
        let mut next = OpenDocument {
            url: format!("{}#details", page.url),
            document_key: page.document_key.clone(),
            ..Default::default()
        };
        assert!(next.replaced(&page, &next.url, false));
        assert!(!next.replaced(&page, &page.url, false));
        next.document_key = "second".into();
        next.url = page.url.clone();
        assert!(next.replaced(&page, &page.url, false));
        assert!(OpenMilestone::parse(&json!({"waitUntil":"load"}), false).is_err());
        assert!(OpenMilestone::parse(&json!({"waitUntil":"typo"}), true).is_err());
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
    fn pending_inputs_resume_without_repeating_the_original_action() {
        let pending = json!({"ok":false, "notFound":true, "dispatched":true, "resumeId":"job-1"});
        assert!(!retryable_target_miss(&pending));
        for action in ["fillForm", "select"] {
            assert_eq!(pending_input_id(action, &pending), Some("job-1"));
            assert_eq!(pending_input_id(action, &json!({"ok":false,"resumeId":"job-1"})), None);
        }
        assert_eq!(pending_input_id("click", &pending), None);
        assert_eq!(pending_input_id("select", &json!({"ok":false,"dispatched":true,"resumeId":""})), None);
    }

    #[test]
    fn document_reference_namespaces_do_not_overlap() {
        let scopes: Vec<_> = [1, 2, 10, 11, 110, 111, 1000, u64::MAX]
            .into_iter().map(runtime_ref_scope).collect();
        for (i, scope) in scopes.iter().enumerate() {
            assert!(scope.bytes().all(|b| b.is_ascii_digit()));
            assert!(!scope.starts_with('0'));
            for (j, other) in scopes.iter().enumerate() {
                assert!(i == j || !other.starts_with(scope));
            }
        }
    }

    #[test]
    fn auto_wait_retries_only_definite_target_misses() {
        assert!(retryable_target_miss(&json!({"ok": false, "notFound": true})));
        for flag in ["stopBatch", "pageChanged", "stopRetry", "dispatched"] {
            assert!(!retryable_target_miss(&json!({"ok":false, "notFound":true, (flag):true})));
        }
        assert!(!retryable_target_miss(&json!({"ok": true, "notFound": true})));
        assert!(!retryable_target_miss(&json!({"ok": false, "error": "timeout"})));
        assert!(!retryable_target_miss(&Value::Null));
    }

    #[test]
    fn spa_settling_checks_render_and_quiet_time_not_page_length() {
        let mut probe = json!({"idle": true, "busy": false, "content": true, "quiet": 32, "ready": true});
        assert!(spa_content_ready(&probe, 32));
        for (key, value) in [("busy", json!(true)), ("idle", json!(false)), ("quiet", json!(10))] {
            let mut loading = probe.clone();
            loading[key] = value;
            assert!(!spa_content_ready(&loading, 60));
        }
        probe["content"] = json!(false);
        assert!(!spa_content_ready(&probe, 32));
        assert!(spa_content_ready(&probe, 120));
        assert!(!spa_content_ready(&Value::Null, 1000));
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
        assert!(is_coalescable_dom_step("highlight", &json!({ "target": "@e2", "label": "这里" })));
        assert_eq!(action_tab_arg("highlight", &json!({"label":"这里", "tabId":"page"})), Some("page"));
        assert!(is_coalescable_dom_step("scroll", &json!({ "direction": "down", "amount": 500 })));
        assert!(!is_coalescable_dom_step("scroll", &json!({ "smooth": true })));
        assert!(!is_coalescable_dom_step("scroll", &json!({ "container":"#grid", "index":42 })));
        assert!(!is_coalescable_dom_step("scroll", &json!({ "container":"#grid", "index":42, "column":7 })));
        assert!(!is_coalescable_dom_step("press", &json!({ "key": "Enter" })));
        assert!(is_coalescable_dom_step("press", &json!({ "key": "Tab" })));
        assert!(!is_coalescable_dom_step("click", &json!({ "target": "@e3" })));
        assert!(is_coalescable_dom_step("click", &json!({ "target": "@e3", "noWait": true })));
        assert!(!is_coalescable_dom_step("click", &json!({ "noWait": true, "native": true })));
        assert!(!is_coalescable_dom_step("click", &json!({ "noWait": true, "focusOnly": true })));
        assert!(!is_coalescable_dom_step("type", &json!({ "enter": true })));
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
        assert!(click_tool["inputSchema"]["properties"]["focusOnly"].is_object());
        assert!(click_tool["inputSchema"]["properties"]["x"].is_object());
        assert!(click_tool["inputSchema"]["properties"]["y"].is_object());
    }

    #[test]
    fn locator_choices_survive_json_compact_and_mcp_error_paths() {
        let suggestions = json!([{"within":"row=张三","also":"杭州\"\n西湖"}]);
        let err = check_runtime_ok(json!({
            "ok": false, "ambiguous":true, "error":"重名", "suggestions": suggestions,
        }), "tab").unwrap_err();
        let details = err.details.as_ref().unwrap();
        assert_eq!(details["suggestions"], suggestions);
        assert_eq!(details["stopRetry"], true);
        let text = compact_action_error(&err);
        assert_eq!(text.lines().count(), 2);
        assert!(text.contains(&suggestions.to_string()));
        let batch = format_compact_text("web.batch", &json!({
            "ok":false,"steps":[{"action":"click","ok":false,"suggestions":suggestions}]
        }));
        assert!(batch.contains(&suggestions.to_string()));
        let found = format_compact_text("web.find", &json!({"matches":[{"context":suggestions[0]}]}));
        assert!(found.contains(&suggestions[0].to_string()));
    }

    #[test]
    fn route_handoff_only_forwards_same_tab_locators() {
        let get = |action, body: Value, next: Value| {
            route_target(action, &body, "orders", Some(&normalize_batch_step(&next).unwrap()))
        };
        let next = json!({"fill":"#name","value":"private","within":"#editor","strict":true});
        assert_eq!(get("click", json!({}), next.clone()),
            Some(json!({"target":"#name","within":"#editor","strict":true})));
        assert!(get("click", json!({"noWait":true}), next.clone()).is_none());
        assert!(get("press", json!({"key":"Enter"}), next).is_some());
        for step in [json!({"click":"@e1"}), json!({"click":"#save","tab":"other"}),
            json!({"fill":"#name","ifPage":"1:page"}), json!({"click":"#save","ifWait":"1:wait"})] {
            assert!(get("click", json!({}), step).is_none());
        }
    }

    #[test]
    fn waits_bind_only_the_next_matching_action() {
        let check = |wait: Value, step: Value| {
            validate_wait_options(&wait).unwrap();
            wait_binding(&wait, Some(&normalize_batch_step(&step).unwrap()))
        };
        let scoped = json!({"within":"row=A","also":"a","target":"button"});
        let click = json!({"within":"row=A","also":"a","click":"button"});
        assert_eq!(check(scoped.clone(),click.clone()),Some("target"));
        assert_eq!(check(json!({"within":"row=A","also":"a","text":"完成"}),click.clone()),Some("region"));
        assert_eq!(check(json!({"within":"row=A","also":"b","target":"button"}),click.clone()),None);
        assert_eq!(check(scoped.clone(),json!({"within":"row=A","also":"a","click":"button","tab":"other"})),None);
        assert_eq!(check(scoped,json!({"within":"row=A","also":"a","click":"button","ifPage":"1:other"})),None);
        assert_eq!(check(json!({"target":"button","state":"actionable"}),json!({"click":"button"})),Some("target"));
        assert_eq!(check(json!({"target":"button"}),json!({"click":"button"})),None);
        for invalid in [json!({"within":"#a","ms":1}),json!({"also":"b","text":"x"}),
            json!({"within":"","target":"button"}), json!({"within":"row=A","target":"#a","fn":"true"}),
            json!({"state":"actionable","text":"ok"}),json!({"state":"actionable","target":"#a","negate":true})]
        {
            assert!(validate_wait_options(&invalid).is_err());
        }
    }

    #[test]
    fn scoped_actions_expose_and_preserve_locator_options() {
        let tools = mcp_tools_list();
        for action in ["click", "fill", "select", "hover", "scroll", "inspect", "find", "press", "paste", "wait"] {
            let name = format!("wise_web_{action}");
            let tool = tools.as_array().unwrap().iter().find(|t| t["name"] == name).unwrap();
            assert_eq!(tool["inputSchema"]["properties"]["within"]["type"], "string");
            assert_eq!(tool["inputSchema"]["properties"]["also"]["type"], "string");
            if !matches!(action, "inspect" | "find") {
                assert_eq!(tool["inputSchema"]["properties"]["strict"]["type"], "boolean");
            }
            let (_, body) = normalize_batch_step(&json!({
                "action": action, "target": "button", "within": "row=张三", "also": "杭州", "strict": true
            })).unwrap();
            assert_eq!(body["within"], "row=张三");
            assert_eq!(body["also"], "杭州");
            assert_eq!(body["strict"], true);
        }
    }

    #[test]
    fn web_drag_placement_receipts_distinguish_aiming_from_verified_order() {
        let (action, body) = normalize_batch_step(&json!({
            "drag":"#a","to":"#b","placement":"left","aimOnly":true
        })).unwrap();
        assert_eq!(action, "drag");
        assert_eq!(body["aimOnly"], true);
        let mut value = json!({"placement":"left","placementVerified":false,"snapshot":{"tree":"订单"}});
        assert!(format_compact_text("web.drag",&value).contains("仅定位，未核对顺序"));
        value["placementVerified"] = json!(true);
        let text = format_compact_text("web.drag",&value);
        assert!(text.contains("目标左侧 [已核对顺序]") && text.contains("订单"));
        let tools = mcp_tools_list();
        let drag = tools.as_array().unwrap().iter().find(|t| t["name"] == "wise_web_drag").unwrap();
        assert_eq!(drag["inputSchema"]["properties"]["aimOnly"]["type"], "boolean");
    }

    #[test]
    fn format_compact_text_tags_native_and_iframe_clicks() {
        let pending = format_compact_text("web.click", &json!({"ok":true,"panelPending":true}));
        assert!(pending.contains("关联面板尚未就绪"));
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
            "wise_web_find",
            "wise_web_extract",
            "wise_web_click",
            "wise_web_fill",
            "wise_web_fill_form",
            "wise_web_select",
            "wise_web_press",
            "wise_web_hover",
            "wise_web_drag",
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
        let scroll = tools.as_array().unwrap().iter()
            .find(|tool| tool["name"] == "wise_web_scroll").unwrap();
        let properties = &scroll["inputSchema"]["properties"];
        assert_eq!(properties["index"]["minimum"], 1);
        assert_eq!(properties["index"]["type"], "integer");
        let text = format_compact_text("web.scroll", &json!({
            "rowIndex":42, "rowRef":"@e7", "rowText":"订单甲", "scrollY":367, "scrollHeight":700
        }));
        assert!(text.contains("row=42 @e7 订单甲"));
        assert_eq!(properties["column"]["minimum"], 1);
        let cell = format_compact_text("web.scroll", &json!({
            "rowIndex":42, "columnIndex":7, "cellRef":"@e8", "cellText":"数量"
        }));
        assert!(cell.contains("cell=42,7 @e8 数量"));
        assert_eq!(properties["within"]["type"], "string");
        assert_eq!(properties["strict"]["type"], "boolean");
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

    #[test]
    fn compact_js_source_shrinks_scripts_and_preserves_templates_and_urls() {
        let sample = r#"
  // full line comment
  const url = "https://example.com//not-a-comment";
  const tpl = `
    // keep comment inside template
      keep leading indent
  `;
  const ok = true;
"#;
        let compacted = compact_js_source(sample);
        assert!(!compacted.contains("full line comment"));
        assert!(compacted.contains("https://example.com//not-a-comment"));
        assert!(compacted.contains("    // keep comment inside template"));
        assert!(compacted.contains("      keep leading indent"));
        assert!(compacted.contains("const ok = true;\n"));

        let early = compacted_early_diagnostics_js();
        let runtime = compacted_runtime_js();
        assert!(
            early.len() * 100 < EARLY_DIAGNOSTICS_INIT_JS.len() * 85,
            "expected >15% reduction for EARLY_DIAGNOSTICS_INIT_JS ({} -> {})",
            EARLY_DIAGNOSTICS_INIT_JS.len(),
            early.len()
        );
        assert!(
            runtime.len() * 100 < WEB_AUTOMATION_RUNTIME_JS.len() * 85,
            "expected >15% reduction for WEB_AUTOMATION_RUNTIME_JS ({} -> {})",
            WEB_AUTOMATION_RUNTIME_JS.len(),
            runtime.len()
        );
    }

    #[test]
    fn userscript_scope_prefix_does_not_overlap_runtime_ref_scopes() {
        let us_scope = "9123456";
        for serial in [1u64, 2, 10, 11, 100, 999999, u64::MAX] {
            let scope = runtime_ref_scope(serial);
            assert!(!scope.starts_with(us_scope));
            assert!(!us_scope.starts_with(&scope));
        }
    }
}
