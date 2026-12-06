/**
 * Origin & navigation security guard for Wise Browse (`stagehand-cli`).
 *
 * Inspired by Microsoft Playwright MCP (`--blocked-origins` / `--allowed-origins`,
 * default `file://` restriction) and Anthropic `browser_toolset_20260801` domain controls:
 * - Blocks dangerous schemes (`file:`, `javascript:`, `data:`, `chrome:`, `chrome-extension:`) by default.
 * - Blocks cloud metadata SSRF endpoints (`169.254.169.254`, `metadata.google.internal`).
 * - Evaluates `blockedOrigins` before `allowedOrigins` (blocklist takes precedence).
 */

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

const ALLOWED_DEFAULT_SCHEMES = new Set(["http:", "https:"]);

/**
 * Normalizes an origin rule list (array or semicolon/comma/newline-delimited string).
 * @param {string[] | string | null | undefined} input
 * @returns {string[]}
 */
export function parseOriginRules(input) {
  if (!input) return [];
  const rawList = Array.isArray(input) ? input : String(input).split(/[;,\n]+/);
  return rawList
    .map((item) => String(item ?? "").trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Matches a parsed URL against a single origin/host rule.
 * Supported rule formats:
 * - Full origin: `https://example.com`, `http://localhost:5173`
 * - Host with wildcard port: `localhost:*`, `127.0.0.1:*`
 * - Wildcard subdomain: `*.example.com` (also matches apex `example.com`)
 * - Plain hostname: `example.com`, `localhost`
 * @param {URL} parsed
 * @param {string} rule
 * @returns {boolean}
 */
export function matchesOriginRule(parsed, rule) {
  const clean = String(rule ?? "").trim().toLowerCase().replace(/\/+$/, "");
  if (!clean) return false;
  if (clean === "*") return true;

  const origin = parsed.origin.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();

  if (clean.includes("://")) {
    if (clean.endsWith(":*")) {
      const prefix = clean.slice(0, -2);
      const schemeHost = `${parsed.protocol.toLowerCase()}//${hostname}`;
      return schemeHost === prefix;
    }
    try {
      const ruleUrl = new URL(clean);
      return ruleUrl.origin.toLowerCase() === origin;
    } catch {
      return origin === clean;
    }
  }

  if (clean.endsWith(":*")) {
    const ruleHost = clean.slice(0, -2);
    if (ruleHost.startsWith("*.")) {
      const base = ruleHost.slice(2);
      return hostname === base || hostname.endsWith(`.${base}`);
    }
    return hostname === ruleHost;
  }

  if (clean.startsWith("*.")) {
    const base = clean.slice(2);
    return hostname === base || hostname.endsWith(`.${base}`);
  }

  if (clean.includes(":")) {
    return hostWithPort === clean;
  }

  return hostname === clean;
}

/**
 * Validates a target URL against scheme, SSRF, blocklist, and allowlist rules.
 * Throws a descriptive `[BROWSER_SECURITY_BLOCKED]` error when disallowed.
 *
 * @param {string} rawUrl
 * @param {{ allowedOrigins?: string[] | string; blockedOrigins?: string[] | string; allowFileUrls?: boolean }} [policy]
 * @returns {string}
 */
export function validateNavigationUrl(rawUrl, policy = {}) {
  const text = String(rawUrl ?? "").trim();
  if (!text) throw new Error("url 不能为空");
  if (/^about:blank(?:$|[?#])/i.test(text)) return text;

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`[BROWSER_SECURITY_BLOCKED] 非法 URL：${text}`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "file:") {
    if (policy.allowFileUrls === true) return text;
    throw new Error(
      "[BROWSER_SECURITY_BLOCKED] 默认禁止访问 file:// 本地文件 URL；如需启用，请在「浏览器设置 → 高级设置」中开启「允许访问本地 file:// 文件」。",
    );
  }

  if (!ALLOWED_DEFAULT_SCHEMES.has(protocol)) {
    throw new Error(
      `[BROWSER_SECURITY_BLOCKED] 禁止导航至高风险协议 ${protocol}（仅允许 http/https 与 about:blank）。`,
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new Error(
      `[BROWSER_SECURITY_BLOCKED] 禁止访问云元数据/敏感内网地址：${hostname}。`,
    );
  }

  const blocked = parseOriginRules(policy.blockedOrigins);
  for (const rule of blocked) {
    if (matchesOriginRule(parsed, rule)) {
      throw new Error(
        `[BROWSER_SECURITY_BLOCKED] 目标地址 ${parsed.origin} 命中域名黑名单规则（${rule}），已阻断导航。`,
      );
    }
  }

  const allowed = parseOriginRules(policy.allowedOrigins);
  if (allowed.length > 0) {
    const ok = allowed.some((rule) => matchesOriginRule(parsed, rule));
    if (!ok) {
      throw new Error(
        `[BROWSER_SECURITY_BLOCKED] 目标地址 ${parsed.origin} 不在允许的域名白名单中，已阻断导航。`,
      );
    }
  }

  return text;
}
