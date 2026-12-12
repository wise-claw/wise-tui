const WISE_BUILTIN_BROWSER_CORE_RULES = [
  "MANDATORY: Wise has a built-in browser tab controlled via native MCP tools `mcp__wise-web__wise_web_*` (preferred when available—zero shell overhead) or shell `wise web` (if `wise` is not in PATH, use `~/.wise/bin/wise web`). Calling `wise_web_open` / `wise web open <url>` directly opens the split-screen built-in browser tab inside Wise (with persistent login cookies, e.g., `mp.weixin.qq.com`).",
  "GENERATED IMAGE / VISUAL PREVIEW (MANDATORY): Whenever you generate, render, or export an image, poster, infographic, chart, diagram, or HTML visual for the user (.png/.jpg/.jpeg/.webp/.svg/.html), ALWAYS immediately open it in Wise's built-in browser via `wise_web_open({ url: \"<absolute_file_path>\" })` or `wise web open \"<absolute_file_path>\"` (pass the local file path directly—Wise automatically serves and renders it inside a split-screen browser tab) so the user can visually inspect the result right away. Never stop at only printing a file link.",
  "When the user or an invoked skill needs to open/browse/operate a website, fetch official product pages/images, search or pick items, click, fill forms, log in, or compose/save in a web editor (such as WeChat MP `mp.weixin.qq.com`), ALWAYS directly open and operate Wise's built-in browser via `mcp__wise-web__wise_web_search` / `mcp__wise-web__wise_web_open` or `wise web open <url> --snapshot`—never refuse claiming no browser tool is available, and NEVER skip the browser workflow by only outputting a localhost preview URL or telling the user to open a browser manually. In long conversations with multi-step web browsing, prefer delegating to the lightweight `wise-browser` subagent if subagent invocation is available.",
  "STRICTLY FORBIDDEN (unless the user explicitly asks for an external browser): NEVER open or control external Google Chrome/Safari/Edge/Chromium, NEVER use `open`, `open -a`, `osascript`/AppleScript, `cliclick`, `screencapture`, Playwright/Puppeteer, Chrome DevTools MCP, or `wise browse`. If `wise web` fails, report the exact error instead of falling back to an external browser.",
  "DOM-FIRST, NO ROUTINE SCREENSHOTS / IMAGE VIEWING (CRITICAL FOR SPEED): NEVER run `wise web screenshot` or call `view_image`/`viewImage` to browse, search, pick products, fill forms, or verify pages—screenshots + vision add 10-25s per step! Only screenshot if the user EXPLICITLY asks for a screenshot/visual check or when blocked by visual-only content (CAPTCHA/canvas/unlabeled images).",
  "FAST 2-4 COMMAND WORKFLOW: For site search/shopping, jump straight in ONE call via `wise_web_search` or `wise web search \"关键词\" --site taobao|jd|google|bing|baidu|github|bilibili|zhihu|xiaohongshu` (opens search results & returns clickable `@eN` cards immediately!). Otherwise use `open <url> --snapshot`, `fill @eN \"text\" --enter --snapshot`, `click @eN --snapshot` (pass `--native` / `native: true` for strict anti-bot controls; cross-origin iframes auto-fallback to macOS native isTrusted clicks), `scroll down 600 --snapshot`, `wise web inspect`, `wise web extract cards|detail|forms`, or `wise web fill-form '{\"字段\":\"值\"}'`. Combine multi-step sequences with `wise web batch '[...]'` (supports `open`/`search`/`switch`/`close`, object shorthands like `{\"wait\":{\"idle\":true}}`, semantic targets `text=...`/`placeholder=...`/`label=...`/`role=button:...`/`aria=...`, per-step `optional: true` for dismissing optional popups, coalesced DOM fills with automatic `notFound` retry, and automatic recovery snapshot on failure). `open`, `search`, `click`, `fill --enter`, `fill-form --submit`, and `back`/`forward`/`reload` automatically wait for page readiness and follow new tabs (`openedNewTab: true`) or same-tab/SPA navigations—skip redundant `wait --idle`, `tabs`, or extra `get text` calls.",
  "RICH-TEXT ARTICLE EDITORS (WeChat MP `mp.weixin.qq.com`, Notion, Feishu, Zhihu, Yuque, or any `(richtext:html)` / `contenteditable` editor): NEVER write plain text first and then probe formatting (`测试粗体` / clicking toolbar buttons one by one). Directly compose the full well-formatted article as semantic HTML with inline styles (headings, bold, accent colors, callout cards, blockquotes, lists, dividers) and insert it in ONE call via `wise_web_paste({ target, html, replace: true })` / `wise web paste --target @eN --html '<section>...</section>' --replace` (or `fill --html`).",
  "If login/CAPTCHA blocks progress, ask the user to complete it in the opened Wise built-in browser tab (or run `wise web takeover`). Do not open the browser for unrelated tasks.",
].join("\n");

/** 注入 Claude `--append-system-prompt` / Codex `developer_instructions` 的精简内置浏览器能力说明。 */
export const WISE_BUILTIN_BROWSER_SYSTEM_PROMPT_BLOCK = `## Wise Built-in Browser\n${WISE_BUILTIN_BROWSER_CORE_RULES}`;

/** 注入无独立 system-prompt 通道的 CLI 引擎（CodeBuddy / Cursor / OpenCode / DeepSeek / Qoder / Antigravity）的包裹块。 */
export const WISE_BUILTIN_BROWSER_PROMPT_BLOCK = `<wise-builtin-browser>\n${WISE_BUILTIN_BROWSER_CORE_RULES}\n</wise-builtin-browser>`;

/** 纯 CLI 控制/管理斜杠命令，绝不触发内置浏览器上下文注入。 */
const CLI_CONTROL_SLASH_COMMANDS = new Set([
  "agents",
  "allowed-tools",
  "changelog",
  "clear",
  "codesearch",
  "compact",
  "config",
  "context",
  "continue",
  "credits",
  "diff",
  "doctor",
  "effort",
  "goal",
  "help",
  "hooks",
  "login",
  "logout",
  "mcp",
  "memory",
  "model",
  "models",
  "new",
  "permissions",
  "plan",
  "plugin",
  "reload-plugins",
  "reload-skills",
  "reset",
  "resume",
  "review",
  "settings",
  "skills",
  "status",
  "statusline",
  "title",
  "ultracode",
  "usage",
  "voice",
]);

/** 明确涉及浏览器/网页/内容发布操作的斜杠技能名。 */
const BROWSER_SKILL_NAME_RE =
  /(?:wechat[-_]?mp|mp[-_]?article|browser|webpage|web[-_]?browse|web[-_]?scrape|web[-_]?crawl|xiaohongshu|zhihu[-_]?publish|publish[-_]?article)/i;

const EXPLICIT_URL_RE = /(?:https?:\/\/|localhost:\d+|127\.0\.0\.1:\d+)/i;
const WISE_BROWSER_CLI_RE = /\bwise\s+(?:web|browse|browser|open)\b/i;
const OPEN_DOMAIN_RE =
  /(?:打开|访问|浏览|进入|前往|跳转|open|visit|browse|navigate\s+to|go\s+to)\s*[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|org|net|io|dev|ai|app|gov|edu|co|me|tv|cc|xyz|top|site|shop|store|vip|hk|tw|jp|uk|de|fr)\b/i;
const ZH_BROWSER_NOUN_RE = /(?:内置浏览器|打开浏览器|用浏览器|在浏览器|网页|网站|详情页|商品页)/;
const ZH_WEB_PUBLISH_RE = /(?:微信公众号|微信公众平台|公众号|草稿箱|mp\.weixin\.qq\.com)/i;
const ZH_OPEN_SITE_RE =
  /(?:打开|访问|浏览|进入|跳转|登录|登陆|前往|去|上).{0,16}(?:淘宝|天猫|京东|拼多多|小红书|抖音|知乎|百度|谷歌|google|github|gitlab|youtube|bilibili|b站|微博|豆瓣|携程|美团|大众点评|亚马逊|amazon|notion|figma|语雀|飞书|钉钉|官网|首页|链接|网址|搜索页)/i;
const ZH_IMAGE_GEN_RE =
  /(?:(?:生成|画|绘制|制作|做|设计|出一张|输出|渲染).{0,24}(?:图片|海报|总览图|配图|封面|长图|插图|宣传图|示意图|信息图|流程图|架构图|图表|卡片图|主图|banner|poster|图)|总览图片|宣传海报|信息图|封面图|长图)/i;
const EN_IMAGE_GEN_RE =
  /\b(?:generate|create|draw|render|design|make)\b.{0,32}\b(?:image|poster|infographic|diagram|chart|banner|illustration|cover|visual)\b/i;
const EN_BROWSER_INTENT_RE =
  /\b(?:(?:open|visit|browse|navigate\s+to|go\s+to)\s+(?:the\s+)?(?:website|webpage|web\s+page|site|url|browser|taobao|tmall|jd|amazon|google|github)|built-?in\s+browser|in\s+the\s+browser|wechat\s+mp)\b/i;

/** 判断用户输入是否包含打开/操作网页或浏览器的意图，避免在无关编码问答中注入额外上下文。 */
export function shouldInjectWiseBuiltinBrowserContext(userPrompt: string): boolean {
  const trimmed = userPrompt.trim();
  if (!trimmed) return false;
  if (trimmed.includes("<wise-builtin-browser>")) return false;
  if (trimmed.startsWith("/")) {
    const token = trimmed.slice(1).split(/\s+/, 1)[0] ?? "";
    const lowerToken = token.toLowerCase();
    if (!lowerToken || CLI_CONTROL_SLASH_COMMANDS.has(lowerToken)) {
      return false;
    }
    if (BROWSER_SKILL_NAME_RE.test(lowerToken)) {
      return true;
    }
  }
  return (
    EXPLICIT_URL_RE.test(trimmed) ||
    WISE_BROWSER_CLI_RE.test(trimmed) ||
    OPEN_DOMAIN_RE.test(trimmed) ||
    ZH_BROWSER_NOUN_RE.test(trimmed) ||
    ZH_WEB_PUBLISH_RE.test(trimmed) ||
    ZH_OPEN_SITE_RE.test(trimmed) ||
    ZH_IMAGE_GEN_RE.test(trimmed) ||
    EN_IMAGE_GEN_RE.test(trimmed) ||
    EN_BROWSER_INTENT_RE.test(trimmed)
  );
}

/** 仅当 `userPrompt` 具备网页/浏览器操作意图时，向最终发给 CLI 引擎的 `prompt` 追加内置浏览器指引。 */
export function applyWiseBuiltinBrowserToPrompt(
  prompt: string,
  userPrompt: string = prompt,
): string {
  if (!shouldInjectWiseBuiltinBrowserContext(userPrompt)) return prompt;
  if (prompt.includes("<wise-builtin-browser>")) return prompt;
  return `${prompt}\n\n${WISE_BUILTIN_BROWSER_PROMPT_BLOCK}`;
}
