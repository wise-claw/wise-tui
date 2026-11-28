/**
 * Deterministic Accessibility Tree `@ref` indexing and resolution for Wise Browse.
 * Turns raw Stagehand / DOM snapshots into compact `@e1`, `@e2` references so
 * host LLM agents can click/fill deterministically without brittle CSS selectors
 * or a second LLM round-trip.
 */

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "listbox",
  "treeitem",
  "dialog",
]);

const DEFAULT_MAX_NODES = 400;
const DEFAULT_MAX_TREE_CHARS = 40_000;

/**
 * Parse a ref token such as `@e12`, `ref=e12`, or `ref=@e12`.
 * Returns normalized `@e12` or `null` if the target is a regular selector.
 * @param {unknown} target
 * @returns {string | null}
 */
export function parseRefToken(target) {
  if (typeof target !== "string") return null;
  const trimmed = target.trim();
  const match = trimmed.match(/^(?:ref=)?@?(e\d+)$/i);
  if (!match) return null;
  // Require either `@` or `ref=` prefix so plain tag/selector names cannot collide.
  if (!trimmed.startsWith("@") && !/^ref=/i.test(trimmed)) return null;
  return `@${match[1].toLowerCase()}`;
}

/**
 * Normalize an XPath into a Stagehand/Playwright `xpath=...` selector.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeXPathSelector(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/^xpath=/i.test(value)) return value;
  return `xpath=${value}`;
}

/**
 * Extract role and accessible name from a formattedTree line body, e.g.:
 *   `button: 登录` -> { role: "button", name: "登录" }
 *   `textbox "Email"` -> { role: "textbox", name: "Email" }
 * @param {string} body
 * @returns {{ role: string; name: string }}
 */
function parseRoleAndName(body) {
  const trimmed = String(body ?? "").trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const role = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const name = trimmed.slice(colonIdx + 1).trim();
    return { role, name };
  }
  const spaceMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s+(.*)$/);
  if (spaceMatch) {
    return {
      role: spaceMatch[1].toLowerCase(),
      name: spaceMatch[2].trim().replace(/^["']|["']$/g, ""),
    };
  }
  return { role: trimmed.toLowerCase(), name: "" };
}

/**
 * Normalize URL to origin + pathname for navigation staleness checks.
 * Query/hash changes on the same page do not invalidate refs automatically.
 * @param {string | null | undefined} rawUrl
 * @returns {string}
 */
export function normalizePageOriginPath(rawUrl) {
  const value = String(rawUrl ?? "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return value.split(/[?#]/)[0] || value;
  }
}

/**
 * Build a compact `@ref`-annotated snapshot from Stagehand v4 `page.snapshot()` output.
 * @param {{ formattedTree?: string; xpathMap?: Record<string, string>; urlMap?: Record<string, string> }} rawSnapshot
 * @param {{ interactive?: boolean; filter?: string; maxNodes?: number; maxChars?: number }} [options]
 */
export function buildRefSnapshot(rawSnapshot, options = {}) {
  const formattedTree = typeof rawSnapshot?.formattedTree === "string" ? rawSnapshot.formattedTree : "";
  const xpathMap = rawSnapshot?.xpathMap && typeof rawSnapshot.xpathMap === "object" ? rawSnapshot.xpathMap : {};
  const urlMap = rawSnapshot?.urlMap && typeof rawSnapshot.urlMap === "object" ? rawSnapshot.urlMap : {};

  const interactiveOnly = options.interactive === true;
  const filterText = typeof options.filter === "string" ? options.filter.trim().toLowerCase() : "";
  const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : DEFAULT_MAX_NODES;
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : DEFAULT_MAX_TREE_CHARS;

  const lines = formattedTree ? formattedTree.split(/\r?\n/) : [];
  /** @type {string[]} */
  const outLines = [];
  /** @type {Record<string, { ref: string; selector: string; role: string; name: string; url?: string; encodedId: string }>} */
  const refs = {};
  let refSeq = 0;
  let totalChars = 0;
  let truncated = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    const match = line.match(/^(\s*)\[([^\]]+)\]\s*(.*)$/);
    if (!match) {
      if (!interactiveOnly && !filterText) {
        if (totalChars + line.length + 1 > maxChars) {
          truncated = true;
          break;
        }
        outLines.push(line);
        totalChars += line.length + 1;
      }
      continue;
    }

    const [, indent, encodedId, body] = match;
    const rawXPath = xpathMap[encodedId];
    const url = typeof urlMap[encodedId] === "string" ? urlMap[encodedId] : undefined;
    const { role, name } = parseRoleAndName(body);
    const isInteractive = INTERACTIVE_ROLES.has(role) || Boolean(url);
    const matchesFilter = !filterText
      || body.toLowerCase().includes(filterText)
      || (url ? url.toLowerCase().includes(filterText) : false);

    if (interactiveOnly && !isInteractive) continue;
    if (filterText && !matchesFilter) continue;

    let rendered;
    if (rawXPath && (isInteractive || filterText || !interactiveOnly) && refSeq < maxNodes) {
      if (isInteractive || filterText) {
        refSeq += 1;
        const ref = `@e${refSeq}`;
        refs[ref] = {
          ref,
          selector: normalizeXPathSelector(rawXPath),
          role,
          name,
          ...(url ? { url } : {}),
          encodedId,
        };
        const urlSuffix = url ? ` (${url})` : "";
        rendered = `${interactiveOnly || filterText ? "" : indent}[${ref}] ${body}${urlSuffix}`;
      } else {
        // Non-interactive context node in full tree mode: omit noisy raw encodedId to save tokens.
        rendered = `${indent}${body}`;
      }
    } else if (!interactiveOnly && !filterText) {
      rendered = `${indent}${body}`;
    } else {
      if (refSeq >= maxNodes) truncated = true;
      continue;
    }

    if (totalChars + rendered.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    outLines.push(rendered);
    totalChars += rendered.length + 1;
  }

  return {
    tree: outLines.join("\n"),
    refCount: refSeq,
    truncated,
    refs,
  };
}

/**
 * Fallback DOM snapshot collector for legacy pages without `page.snapshot()`.
 * Collects visible interactive elements and builds deterministic XPath selectors.
 * @param {any} page
 * @param {{ interactive?: boolean; filter?: string; maxNodes?: number }} [options]
 */
export async function collectDomFallbackSnapshot(page, options = {}) {
  if (typeof page?.evaluate !== "function") {
    return { tree: "", refCount: 0, truncated: false, refs: {} };
  }
  const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : DEFAULT_MAX_NODES;
  const filterText = typeof options.filter === "string" ? options.filter.trim().toLowerCase() : "";

  const items = await page.evaluate(
    ({ limit, filter }) => {
      const selector = [
        "a[href]",
        "button",
        "input:not([type='hidden'])",
        "select",
        "textarea",
        "[role='button']",
        "[role='link']",
        "[role='textbox']",
        "[role='searchbox']",
        "[role='combobox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='switch']",
        "[role='tab']",
        "[role='menuitem']",
        "[contenteditable='true']",
      ].join(",");

      const getXPath = (el) => {
        if (!el || el.nodeType !== 1) return "";
        const parts = [];
        let node = el;
        while (node && node.nodeType === 1) {
          const tag = node.tagName.toLowerCase();
          let index = 1;
          let sibling = node.previousElementSibling;
          while (sibling) {
            if (sibling.tagName.toLowerCase() === tag) index += 1;
            sibling = sibling.previousElementSibling;
          }
          parts.unshift(`${tag}[${index}]`);
          node = node.parentElement;
        }
        return `/${parts.join("/")}`;
      };

      const nodes = Array.from(document.querySelectorAll(selector));
      const collected = [];
      for (const el of nodes) {
        if (collected.length >= limit) break;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const style = window.getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") continue;

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role")
          || (tag === "a" ? "link"
            : tag === "button" ? "button"
              : tag === "select" ? "combobox"
                : tag === "textarea" ? "textbox"
                  : tag === "input" ? (el.type === "checkbox" ? "checkbox" : el.type === "radio" ? "radio" : el.type === "submit" || el.type === "button" ? "button" : "textbox")
                    : tag);
        const name = (
          el.getAttribute("aria-label")
          || el.getAttribute("placeholder")
          || el.getAttribute("title")
          || el.innerText
          || el.textContent
          || el.value
          || ""
        ).replace(/\s+/g, " ").trim().slice(0, 120);
        const url = tag === "a" ? el.href || "" : "";
        const haystack = `${role} ${name} ${url}`.toLowerCase();
        if (filter && !haystack.includes(filter)) continue;

        collected.push({
          role,
          name,
          url,
          xpath: getXPath(el),
        });
      }
      return collected;
    },
    { limit: maxNodes, filter: filterText },
  );

  const refs = {};
  const lines = [];
  for (let i = 0; i < (items?.length ?? 0); i += 1) {
    const item = items[i];
    const ref = `@e${i + 1}`;
    refs[ref] = {
      ref,
      selector: normalizeXPathSelector(item.xpath),
      role: item.role,
      name: item.name,
      ...(item.url ? { url: item.url } : {}),
      encodedId: `dom-${i + 1}`,
    };
    const label = item.name ? `${item.role}: ${item.name}` : item.role;
    const suffix = item.url ? ` (${item.url})` : "";
    lines.push(`[${ref}] ${label}${suffix}`);
  }
  return {
    tree: lines.join("\n"),
    refCount: lines.length,
    truncated: (items?.length ?? 0) >= maxNodes,
    refs,
  };
}

/**
 * Per-tab registry storing the latest `@eN` -> XPath mapping.
 */
export function createRefRegistry() {
  /** @type {Map<unknown, { url: string; originPath: string; refs: Record<string, { ref: string; selector: string; role: string; name: string; url?: string; encodedId: string }>; createdAt: number }>} */
  const store = new Map();

  return {
    set(pageKey, url, refs) {
      store.set(pageKey, {
        url: String(url ?? ""),
        originPath: normalizePageOriginPath(url),
        refs: refs && typeof refs === "object" ? refs : {},
        createdAt: Date.now(),
      });
    },
    invalidate(pageKey) {
      store.delete(pageKey);
    },
    clear() {
      store.clear();
    },
    getSnapshotMeta(pageKey) {
      const entry = store.get(pageKey);
      if (!entry) return null;
      return { url: entry.url, refCount: Object.keys(entry.refs).length, createdAt: entry.createdAt };
    },
    /**
     * Resolve a target string. If it's a `@eN` ref, return the mapped selector;
     * otherwise return the selector unchanged.
     * @param {unknown} pageKey
     * @param {string} target
     * @param {string | null | undefined} [currentUrl]
     * @returns {{ selector: string; ref: string | null; entry: any }}
     */
    resolve(pageKey, target, currentUrl) {
      const ref = parseRefToken(target);
      if (!ref) return { selector: String(target ?? ""), ref: null, entry: null };

      const record = store.get(pageKey);
      if (!record || !record.refs[ref]) {
        throw new Error(`引用 ${ref} 不存在或已失效，请先执行 snapshot 获取最新元素引用`);
      }
      if (currentUrl && record.originPath) {
        const currentOriginPath = normalizePageOriginPath(currentUrl);
        if (currentOriginPath && currentOriginPath !== record.originPath) {
          throw new Error(`页面已跳转（当前 ${currentUrl}），引用 ${ref} 已失效，请先重新执行 snapshot`);
        }
      }
      return {
        selector: record.refs[ref].selector,
        ref,
        entry: record.refs[ref],
      };
    },
  };
}
