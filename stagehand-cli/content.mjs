/**
 * High-fidelity DOM-to-Markdown extraction and Set-of-Marks (SoM) visual overlay
 * scripts for Wise Browse. Zero external dependencies; runs directly inside the page.
 */

const DEFAULT_MAX_MARKDOWN_CHARS = 60_000;
const DEFAULT_MAX_SOM_MARKS = 120;

/**
 * Normalize whitespace and bound Markdown output length.
 * @param {string} raw
 * @param {number} [maxChars]
 */
export function normalizeMarkdown(raw, maxChars = DEFAULT_MAX_MARKDOWN_CHARS) {
  const cleaned = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}\n\n…(truncated)`;
}

/**
 * In-page function string that converts the main content (or a target element)
 * into structured Markdown preserving headings, links, lists, code blocks,
 * blockquotes, and pipe tables while stripping navigation/script/style noise.
 */
export const DOM_TO_MARKDOWN_FN = `function(opts) {
  var skipTags = { SCRIPT:1, STYLE:1, NOSCRIPT:1, TEMPLATE:1, SVG:1, IFRAME:1, HEAD:1 };
  var noiseTags = { NAV:1, FOOTER:1, ASIDE:1 };
  var maxChars = (opts && opts.maxChars) || ${DEFAULT_MAX_MARKDOWN_CHARS};
  var targetSelector = opts && opts.selector ? String(opts.selector) : "";

  function isHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute("aria-hidden") === "true" || el.hidden) return true;
    try {
      var st = window.getComputedStyle(el);
      return st.display === "none" || st.visibility === "hidden";
    } catch (e) { return false; }
  }

  function resolveRoot() {
    if (targetSelector) {
      if (targetSelector.indexOf("xpath=") === 0 || targetSelector.indexOf("/") === 0) {
        var xp = targetSelector.replace(/^xpath=/i, "");
        try {
          var res = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
          if (res.singleNodeValue) return res.singleNodeValue;
        } catch (e) {}
      } else {
        var found = document.querySelector(targetSelector);
        if (found) return found;
      }
    }
    var candidates = [document.querySelector("main"), document.querySelector("article"), document.querySelector("[role='main']")];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (c && (c.innerText || "").trim().length >= 120) return c;
    }
    return document.body || document.documentElement;
  }

  function inlineText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue.replace(/\\s+/g, " ");
    if (node.nodeType !== 1) return "";
    var tag = node.tagName;
    if (skipTags[tag] || isHidden(node)) return "";
    if (tag === "BR") return "\\n";
    if (tag === "CODE") {
      var code = (node.textContent || "").trim();
      return code ? "\`" + code.replace(/\`/g, "'") + "\`" : "";
    }
    if (tag === "IMG") {
      var alt = (node.getAttribute("alt") || "").trim();
      var src = node.src || node.getAttribute("src") || "";
      return alt && src ? "![" + alt + "](" + src + ")" : "";
    }
    if (tag === "A") {
      var label = childrenInline(node).trim();
      var href = node.href || node.getAttribute("href") || "";
      if (!label) return "";
      if (href && /^https?:/i.test(href)) return "[" + label + "](" + href + ")";
      return label;
    }
    if (tag === "STRONG" || tag === "B") {
      var s = childrenInline(node).trim();
      return s ? "**" + s + "**" : "";
    }
    return childrenInline(node);
  }

  function childrenInline(el) {
    var out = "";
    for (var i = 0; i < el.childNodes.length; i++) {
      out += inlineText(el.childNodes[i]);
    }
    return out;
  }

  function renderTable(table) {
    var rows = Array.from(table.querySelectorAll("tr"));
    if (!rows.length) return "";
    var lines = [];
    for (var r = 0; r < rows.length; r++) {
      var cells = Array.from(rows[r].children).filter(function(c) { return c.tagName === "TH" || c.tagName === "TD"; });
      if (!cells.length) continue;
      var vals = cells.map(function(c) { return childrenInline(c).replace(/\\|/g, "\\\\|").replace(/\\s+/g, " ").trim(); });
      lines.push("| " + vals.join(" | ") + " |");
      if (lines.length === 1) {
        lines.push("| " + vals.map(function() { return "---"; }).join(" | ") + " |");
      }
    }
    return lines.length ? "\\n\\n" + lines.join("\\n") + "\\n\\n" : "";
  }

  function walk(node, depth, stripNoise) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue.replace(/\\s+/g, " ");
    if (node.nodeType !== 1) return "";
    var tag = node.tagName;
    if (skipTags[tag] || isHidden(node)) return "";
    if (stripNoise && noiseTags[tag]) return "";

    if (/^H[1-6]$/.test(tag)) {
      var lvl = Number(tag.slice(1));
      var h = childrenInline(node).trim();
      return h ? "\\n\\n" + "#".repeat(lvl) + " " + h + "\\n\\n" : "";
    }
    if (tag === "PRE") {
      var codeEl = node.querySelector("code");
      var text = (codeEl ? codeEl.textContent : node.textContent) || "";
      return text.trim() ? "\\n\\n\`\`\`\\n" + text.replace(/\\n+$/, "") + "\\n\`\`\`\\n\\n" : "";
    }
    if (tag === "BLOCKQUOTE") {
      var bq = childrenBlock(node, depth, stripNoise).trim();
      if (!bq) return "";
      return "\\n\\n" + bq.split("\\n").map(function(l) { return "> " + l; }).join("\\n") + "\\n\\n";
    }
    if (tag === "TABLE") return renderTable(node);
    if (tag === "UL" || tag === "OL") {
      var items = Array.from(node.children).filter(function(c) { return c.tagName === "LI"; });
      var indent = "  ".repeat(Math.min(depth, 4));
      var out = [];
      for (var i = 0; i < items.length; i++) {
        var prefix = tag === "OL" ? (i + 1) + ". " : "- ";
        var content = childrenInline(items[i]).trim();
        if (content) out.push(indent + prefix + content);
      }
      return out.length ? "\\n" + out.join("\\n") + "\\n" : "";
    }
    if (tag === "P" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") {
      var inner = childrenBlock(node, depth, stripNoise).trim();
      return inner ? "\\n\\n" + inner + "\\n\\n" : "";
    }
    if (tag === "A" || tag === "IMG" || tag === "CODE" || tag === "STRONG" || tag === "B" || tag === "BR") {
      return inlineText(node);
    }
    return childrenBlock(node, depth, stripNoise);
  }

  function childrenBlock(el, depth, stripNoise) {
    var out = "";
    for (var i = 0; i < el.childNodes.length; i++) {
      out += walk(el.childNodes[i], depth, stripNoise);
      if (out.length > maxChars * 1.5) break;
    }
    return out;
  }

  var root = resolveRoot();
  var stripNoise = !targetSelector && root === document.body;
  var md = walk(root, 0, stripNoise);
  return md.replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, maxChars);
}`;

/**
 * In-page function string that draws numbered Set-of-Marks (`@e1`, `@e2`, ...)
 * bounding boxes over visible interactive elements and returns their XPath + box metadata.
 */
export const SOM_INJECT_FN = `function(opts) {
  var limit = (opts && opts.maxMarks) || ${DEFAULT_MAX_SOM_MARKS};
  var old = document.getElementById("__wise-som-overlay");
  if (old) old.remove();

  var selector = [
    "a[href]", "button", "input:not([type='hidden'])", "select", "textarea",
    "[role='button']", "[role='link']", "[role='textbox']", "[role='searchbox']",
    "[role='combobox']", "[role='checkbox']", "[role='radio']", "[role='switch']",
    "[role='tab']", "[role='menuitem']", "[contenteditable='true']"
  ].join(",");

  function getXPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1) {
      var tag = node.tagName.toLowerCase();
      var idx = 1;
      var sib = node.previousElementSibling;
      while (sib) {
        if (sib.tagName.toLowerCase() === tag) idx += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + "[" + idx + "]");
      node = node.parentElement;
    }
    return "/" + parts.join("/");
  }

  var container = document.createElement("div");
  container.id = "__wise-som-overlay";
  container.setAttribute("data-wise-som", "true");
  container.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";

  var vw = window.innerWidth || 1280;
  var vh = window.innerHeight || 720;
  var nodes = Array.from(document.querySelectorAll(selector));
  var marks = [];

  for (var i = 0; i < nodes.length && marks.length < limit; i++) {
    var el = nodes[i];
    var rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < 0 || rect.right < 0 || rect.top > vh || rect.left > vw) continue;
    var st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;

    var seq = marks.length + 1;
    var ref = "@e" + seq;
    var tag = el.tagName.toLowerCase();
    var role = el.getAttribute("role")
      || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : tag === "input" ? "textbox" : tag);
    var name = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.innerText || el.value || "")
      .replace(/\\s+/g, " ").trim().slice(0, 80);

    var box = document.createElement("div");
    box.style.cssText = "position:fixed;box-sizing:border-box;border:2px solid #ff4d4f;border-radius:3px;pointer-events:none;"
      + "left:" + Math.round(rect.left) + "px;top:" + Math.round(rect.top) + "px;"
      + "width:" + Math.round(rect.width) + "px;height:" + Math.round(rect.height) + "px;";
    var badge = document.createElement("span");
    badge.textContent = ref;
    badge.style.cssText = "position:absolute;left:-2px;top:-18px;background:#ff4d4f;color:#fff;font:600 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace;padding:0 4px;border-radius:3px;white-space:nowrap;";
    box.appendChild(badge);
    container.appendChild(box);

    marks.push({
      ref: ref,
      role: role,
      name: name,
      xpath: getXPath(el),
      box: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
    });
  }
  (document.body || document.documentElement).appendChild(container);
  return marks;
}`;

export const SOM_CLEANUP_SCRIPT = `(function () {
  var el = document.getElementById("__wise-som-overlay");
  if (el) el.remove();
})();`;
