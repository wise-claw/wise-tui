/**
 * Lightweight runtime diagnostics (console errors, uncaught JS exceptions,
 * and 4xx/5xx or failed fetch/XHR requests) attached to browser automation sessions.
 *
 * Works across local, CDP, and Browserbase sessions without extra CDP ports.
 */

const MAX_PAGE_BUFFER = 100;
const DEFAULT_MAX_EVENTS = 80;

/**
 * Idempotent init script injected into documents to capture page errors,
 * unhandled promise rejections, and failed/4xx/5xx fetch & XHR calls.
 */
export const DIAGNOSTICS_INIT_SCRIPT = `(function () {
  try {
    if (window.__wiseDiagInstalled) return;
    window.__wiseDiagInstalled = true;
    var buf = [];
    var MAX = ${MAX_PAGE_BUFFER};
    var push = function (ev) {
      try {
        buf.push(ev);
        if (buf.length > MAX) buf.splice(0, buf.length - MAX);
      } catch (e) {}
    };
    window.__wiseDiagDrain = function () {
      var out = buf.slice();
      buf.length = 0;
      return out;
    };
    window.addEventListener("error", function (ev) {
      try {
        var msg = (ev && ev.message) || "Script error";
        var src = (ev && ev.filename) || "";
        var line = (ev && ev.lineno) || 0;
        push({
          kind: "page-error",
          message: src ? (msg + " at " + src + ":" + line) : String(msg),
          url: src || location.href,
          ts: Date.now()
        });
      } catch (e) {}
    });
    window.addEventListener("unhandledrejection", function (ev) {
      try {
        var r = ev && ev.reason;
        var msg = r && r.message ? r.message : String(r || "Unhandled rejection");
        push({
          kind: "page-error",
          message: "UnhandledRejection: " + msg.slice(0, 300),
          url: location.href,
          ts: Date.now()
        });
      } catch (e) {}
    });
    if (typeof window.fetch === "function") {
      var origFetch = window.fetch;
      window.fetch = function (input, init) {
        var started = Date.now();
        var reqUrl = typeof input === "string" ? input : (input && input.url) || "";
        var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
        return origFetch.apply(this, arguments).then(function (resp) {
          if (resp && resp.status >= 400) {
            push({
              kind: "network-http",
              method: method,
              url: String(resp.url || reqUrl).slice(0, 300),
              status: resp.status,
              durationMs: Date.now() - started,
              ts: Date.now()
            });
          }
          return resp;
        }, function (err) {
          push({
            kind: "network-failed",
            method: method,
            url: String(reqUrl).slice(0, 300),
            message: String((err && err.message) || err || "fetch failed").slice(0, 200),
            durationMs: Date.now() - started,
            ts: Date.now()
          });
          throw err;
        });
      };
    }
    if (typeof window.XMLHttpRequest === "function") {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__wiseMethod = String(method || "GET").toUpperCase();
        this.__wiseUrl = String(url || "");
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        var started = Date.now();
        xhr.addEventListener("loadend", function () {
          try {
            if (xhr.status >= 400) {
              push({
                kind: "network-http",
                method: xhr.__wiseMethod || "GET",
                url: String(xhr.responseURL || xhr.__wiseUrl || "").slice(0, 300),
                status: xhr.status,
                durationMs: Date.now() - started,
                ts: Date.now()
              });
            }
          } catch (e) {}
        });
        xhr.addEventListener("error", function () {
          try {
            push({
              kind: "network-failed",
              method: xhr.__wiseMethod || "GET",
              url: String(xhr.__wiseUrl || "").slice(0, 300),
              message: "XHR network error",
              durationMs: Date.now() - started,
              ts: Date.now()
            });
          } catch (e) {}
        });
        return origSend.apply(this, arguments);
      };
    }
    var origConsoleErr = console.error;
    if (typeof origConsoleErr === "function") {
      console.error = function () {
        try {
          var parts = [];
          for (var i = 0; i < arguments.length; i++) {
            var a = arguments[i];
            parts.push(typeof a === "string" ? a : (a && a.message) ? a.message : String(a));
          }
          push({
            kind: "console-error",
            source: "shim",
            message: parts.join(" ").slice(0, 300),
            ts: Date.now()
          });
        } catch (e) {}
        return origConsoleErr.apply(this, arguments);
      };
    }
  } catch (e) {}
})();`;

function formatConsoleEvent(event) {
  const type = String(event?.type?.() ?? event?.type ?? event?.params?.type ?? "").toLowerCase();
  if (type !== "error" && type !== "assert" && type !== "warning") return null;
  let message = "";
  if (typeof event?.text === "function") {
    message = String(event.text() ?? "");
  } else if (typeof event?.text === "string") {
    message = event.text;
  } else if (Array.isArray(event?.params?.args)) {
    message = event.params.args
      .map((a) => a?.description ?? a?.value ?? "")
      .filter(Boolean)
      .join(" ");
  }
  message = message.replace(/\s+/g, " ").trim().slice(0, 300);
  if (!message) return null;
  return {
    kind: type === "warning" ? "console-warning" : "console-error",
    source: "cdp",
    message,
    ts: Date.now(),
  };
}

/**
 * Summarize an array of diagnostic events into structured buckets.
 * @param {Array<any>} events
 */
export function summarizeDiagnostics(events) {
  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];
  const failedRequests = [];

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.kind === "console-error") {
      consoleErrors.push(ev.message);
    } else if (ev.kind === "console-warning") {
      consoleWarnings.push(ev.message);
    } else if (ev.kind === "page-error") {
      pageErrors.push(ev.message);
    } else if (ev.kind === "network-http") {
      failedRequests.push(`${ev.method || "GET"} ${ev.url || ""} -> ${ev.status}`);
    } else if (ev.kind === "network-failed") {
      failedRequests.push(`${ev.method || "GET"} ${ev.url || ""} -> ${ev.message || "failed"}`);
    }
  }

  return {
    consoleErrors,
    consoleWarnings,
    pageErrors,
    failedRequests,
    errorCount: consoleErrors.length + pageErrors.length + failedRequests.length,
    total: consoleErrors.length + consoleWarnings.length + pageErrors.length + failedRequests.length,
  };
}

/**
 * Per-page ring buffer diagnostics store.
 */
export function createDiagnosticsStore({ maxEventsPerPage = DEFAULT_MAX_EVENTS } = {}) {
  let seq = 0;
  let contextInitInstalled = false;
  /** @type {Map<unknown, Array<any>>} */
  const eventsByPage = new Map();
  // Stagehand v4 returns a subscription asynchronously. Playwright-style pages
  // instead require the exact callback passed to on() when detaching.
  const pages = new Map();

  function invalidate(key) {
    const state = pages.get(key);
    pages.delete(key);
    eventsByPage.delete(key);
    state?.detach?.();
  }

  function disposeConsole(page, listener, subscription) {
    try {
      const result = typeof subscription?.unsubscribe === "function"
        ? subscription.unsubscribe()
        : (page.off ?? page.removeListener)?.call(page, "console", listener);
      Promise.resolve(result).catch(() => {});
    } catch { /* page may have already closed */ }
  }

  function record(key, ev) {
    if (!ev || typeof ev !== "object") return;
    const list = eventsByPage.get(key) ?? [];
    seq += 1;
    list.push({ ...ev, seq });
    if (list.length > maxEventsPerPage) {
      list.splice(0, list.length - maxEventsPerPage);
    }
    eventsByPage.set(key, list);
  }

  function ingestDrained(key, drained) {
    if (!Array.isArray(drained) || drained.length === 0) return;
    const hasNativeConsole = pages.get(key)?.attached;
    for (const ev of drained) {
      // Avoid duplicating console.error if native page.on('console') is already capturing it.
      if (hasNativeConsole && ev?.kind === "console-error" && ev?.source === "shim") continue;
      record(key, ev);
    }
  }

  return {
    async installOnContext(context) {
      if (typeof context?.addInitScript === "function") {
        try {
          await context.addInitScript(DIAGNOSTICS_INIT_SCRIPT);
          contextInitInstalled = true;
        } catch {
          contextInitInstalled = false;
        }
      }
    },

    async ensurePage(page, key, { force = false } = {}) {
      if (!page) return;
      const state = pages.get(key) ?? { attached: false, injected: false };
      pages.set(key, state);
      if (!state.attached && typeof page.on === "function") {
        state.attached = true;
        const listener = (ev) => {
          if (pages.get(key) !== state) return;
          const formatted = formatConsoleEvent(ev);
          if (formatted) record(key, formatted);
        };
        try {
          const subscription = await page.on("console", listener);
          const detach = () => disposeConsole(page, listener, subscription);
          if (pages.get(key) !== state) return detach();
          state.detach = detach;
        } catch {
          if (pages.get(key) !== state) return;
          state.attached = false;
        }
      }
      // When context.addInitScript is active, every document already installs the shim on load.
      // Avoid a redundant page.evaluate round-trip on every single click/fill/press action.
      if (typeof page.evaluate === "function" && (force || (!contextInitInstalled && !state.injected))) {
        try {
          await page.evaluate(DIAGNOSTICS_INIT_SCRIPT);
          state.injected = true;
        } catch {
          // best-effort injection
        }
      }
    },

    markNavigated(key) {
      const state = pages.get(key);
      if (state) state.injected = false;
    },

    async drainPage(page, key) {
      if (!page || typeof page.evaluate !== "function") return;
      const state = pages.get(key);
      const drained = await page
        .evaluate("typeof window.__wiseDiagDrain === 'function' ? window.__wiseDiagDrain() : []")
        .catch(() => []);
      if (pages.get(key) === state) ingestDrained(key, drained);
    },

    /**
     * Drain diagnostics and read `{ url, title }` in a single CDP `page.evaluate` round-trip.
     * Returns `{ url, title }` when evaluation succeeded, or `null` to fall back to separate calls.
     */
    async drainAndReadMeta(page, key) {
      if (!page || typeof page.evaluate !== "function") return null;
      const state = pages.get(key);
      const payload = await page
        .evaluate(
          "(function(){ return { url: String(location.href || ''), title: String(document.title || ''), diag: typeof window.__wiseDiagDrain === 'function' ? window.__wiseDiagDrain() : [] }; })()",
        )
        .catch(() => null);
      if (!payload || typeof payload !== "object") return null;
      if (pages.get(key) === state) ingestDrained(key, payload.diag);
      return {
        url: typeof payload.url === "string" && payload.url ? payload.url : null,
        title: typeof payload.title === "string" ? payload.title : null,
      };
    },

    cursor() {
      return seq;
    },

    /**
     * Return only errors/failures recorded after `afterSeq`, or `null` if none occurred.
     */
    deltaErrorsSince(key, afterSeq) {
      const list = eventsByPage.get(key);
      if (!list || list.length === 0) return null;
      const fresh = list.filter((ev) => ev.seq > afterSeq);
      if (fresh.length === 0) return null;
      const summary = summarizeDiagnostics(fresh);
      if (summary.errorCount === 0) return null;
      const out = {};
      if (summary.pageErrors.length) out.pageErrors = summary.pageErrors;
      if (summary.consoleErrors.length) out.consoleErrors = summary.consoleErrors;
      if (summary.failedRequests.length) out.failedRequests = summary.failedRequests;
      return out;
    },

    getSummary(key, { clear = false } = {}) {
      const list = eventsByPage.get(key) ?? [];
      const summary = summarizeDiagnostics(list);
      if (clear) eventsByPage.set(key, []);
      return summary;
    },

    record,

    invalidate,

    retainPages(live) {
      for (const key of pages.keys()) if (!live.has(key)) invalidate(key);
      for (const key of eventsByPage.keys()) if (!live.has(key)) eventsByPage.delete(key);
    },

    clear() {
      contextInitInstalled = false;
      for (const key of pages.keys()) invalidate(key);
      eventsByPage.clear();
    },
  };
}
