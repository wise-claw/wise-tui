---
name: wise-browse
description: "Default to Wise's built-in browser (`wise web` / `wise browse`) for requested browser operations, automated tests, and page acceptance. Do not initiate browser acceptance solely because a page was changed."
---

# Wise Browse Skill

**Default to Wise's built-in browser** (`wise web` / `wise open`) for all in-session browser operations, automated testing, and page checks. `wise browse` also routes standard page operations (`open`, `snapshot`, `click`, `fill`, `get`, `assert`, `screenshot`, `batch`, etc.) to Wise's built-in browser by default; pass `--external` (or call `wise-browse` directly) only when external Chromium is explicitly needed. The Wise session-tools menu has a separate「浏览器设置」entry, which is **configuration only** (local/cloud/CDP, CLI install; window/login/model settings are under「高级设置」).「桌面控制设置」is a separate entry for native apps. Do not tell the user to operate the page from that icon.

## 在 Wise 内置浏览器中高速自动操作（默认首选：零冷启动、共享登录态、带 AI 视觉反馈）

When operating on web pages inside Wise — opening, inspecting, clicking, filling forms, scrolling, extracting Markdown, asserting, or taking screenshots — **always use Wise's built-in browser first (`wise web` or `wise browse`)** (operates directly on the embedded native WebView right inside Wise's split pane, <30ms latency, zero external Chromium launch, shared persistent login cookies, and Antigravity-style live AI border & cursor feedback):

```bash
# 打开并等待加载就绪（默认自动聚焦内置浏览器标签页；加 --snapshot 一步返回当前视口 @eN 快照）
wise web open https://example.com
wise web open https://example.com --snapshot       # 打开并直接返回当前视口 @eN，省去一次往返
wise open https://example.com                      # 快捷别名
wise open localhost:5173 --reload --interval 5     # 打开并开启定时自动刷新
wise reload [url] [--all] [--interval 10|--off]    # 静默刷新或管理自动刷新

# 确定性 @e1/@e2 高速自动化（毫秒级响应）
wise web tabs                                      # 列出全部内置浏览器标签页
wise web search "关键词" --site taobao             # 一步直达站内搜索并抽取可点击 @eN 卡片（支持 taobao/tmall/jd/baidu/google/bing/github/bilibili/zhihu/xiaohongshu/amazon）
wise web inspect                                   # 极速 DOM 摘要（一次返回视口 @eN 卡片信息 + 正文摘录，默认紧凑纯文本，免截图读图）
wise web extract cards|detail|forms|tables|links   # 一键抽取主内容区商品卡片、详情页摘要（标题/价格/行动按钮）或表单字段并绑定 @eN
wise web fill-form '{"标题":"...","摘要":"..."}'   # 单次调用按字段名/placeholder/label 批量填写整个表单
wise web mcp                                       # 零冷启动内置浏览器 stdio MCP 服务（Wise Claude 会话自动挂载 Streamable-HTTP `wise-web` MCP 与 `wise-browser` 轻量 Subagent）
wise web snapshot -i [--viewport] [--summary]      # 提取交互元素 @e1/@e2 快照（加 --hrefs 输出清洗后的链接，加 --json 输出原始 JSON）
wise web snapshot -i --diff                        # 增量 diff，仅输出 +/- 变化行
wise web find "登录" --role button                 # 语义查找元素并直接返回 @eN 与坐标
wise web click @e3 [--snapshot] [--native] [--wait 3000]  # 点击（自动等待元素出现 + 防吸顶遮挡 + Antigravity 实时光标反馈，支持 text=/placeholder=/label=/role= 语义定位；`--native` 注入 macOS 原生 `isTrusted=true` 点击，命中跨域 iframe 时自动回退）
wise web fill @e2 "Wise" --enter [--snapshot]      # 填写输入框（支持 @eN/placeholder=/label= 定位，兼容 React/Vue/TipTap/Lexical/公众号编辑器，加 --html 支持富文本）
wise web type @e2 " 追加文本"                      # 追加输入
wise web select @e5 "选项名"                       # 下拉选择
wise web press "Cmd+a" | "Shift+Tab" | Backspace   # 支持组合键解析、全选、删除与 Tab 焦点切换
wise web hover @e4                                 # 悬停触发菜单/提示
wise web scroll down 600                           # 智能滚动（自动识别 SPA 内部可滚容器或 --container）
wise web drag @e1 @e2                              # 平滑拖拽（Pointer + Mouse + HTML5 DnD）
wise web highlight @e3 "这里有样式问题"            # 页面内 Antigravity 风格红框聚光灯标注
wise web upload ./cover.png [--target @e3]         # 免原生弹窗直接上传本地图片/文件（自动定位隐藏 input[type=file] 或拖拽区）
wise web paste --html '<section>...</section>' [--target @e3] [--replace]  # 直接向富文本编辑器（公众号 ProseMirror/UEditor/Notion/飞书等）一次性粘贴完整内联样式 HTML（免逐个点格式按钮或试探格式）；亦支持 `--image ./chart.png` 或纯文本
wise web dialog accept|dismiss|reset [text]        # 预设 alert/confirm/prompt 自动应答策略，防止弹窗卡死
wise web wait "#app" --timeout 8000                # 等待元素/文本/URL/加载完成
wise web wait --idle                               # 等待 SPA 网络请求空闲 + DOM 变更稳定
wise web diagnostics [--clear]                     # 一键读取页面报错、未捕获异常与失败网络请求
wise web console --level error                     # 读取控制台日志与异常
wise web network --failed                          # 读取失败的 fetch/XHR 请求与在途请求数
wise web cookies [list|clear] [--domain example]   # 读取或按域名清理内置浏览器 Cookie
wise web storage get|set|clear [key] [value]       # 读写 localStorage / --session sessionStorage
wise web get markdown [--main]                     # 提取含 GFM 表格与绝对链接的干净 Markdown（--main 仅正文）
wise web eval "await fetch('/api/me').then(r=>r.json())"  # 支持同步与 async/await Promise 求值
wise web assert title contains "Example"           # 确定性断言（title/url/text/visible/hidden/checked/value）
wise web screenshot                                # macOS 原生 WKWebView 零权限高速截图（默认 1280px 宽，--full-res 保留 Retina 原分辨率）
wise web screenshot --som                          # 带 @eN 编号角标截图（默认紧凑 JPEG 并同步返回可见 @eN 列表，免额外 snapshot；加 --png 输出 PNG）
wise web screenshot --selector @e3                 # 原生元素级精准裁剪截图
wise web batch '[{"open":"https://example.com"},{"click":"text=关闭","optional":true},{"wait":{"idle":true}},{"click":"@e1"}]' --snapshot  # 连续多步操作（支持 open/search/switch/close、对象简写、optional 容错跳过、自动 SPA 等待与失败现场快照）
wise web cancel                                    # 中止当前标签页自动操作并将焦点交回用户
wise web back | forward | reload | close [--snapshot]  # 历史导航（默认等待加载就绪）与关闭标签页
```

Programmatic forms (via `wise-collab`):
- `wise-collab web snapshot '{"interactive":true}'`
- `wise-collab web batch '{"steps":[{"fill":"@e2","value":"Wise"},{"click":"@e3"}]}'`
- `wise-collab ui open-web '{"url":"https://example.com","focus":true,"reload":false,"intervalSeconds":10}'`
- `wise-collab ui reload-web '{"url":"https://example.com","all":false,"focus":false,"intervalSeconds":10}'`

Use external Stagehand Chromium (`wise browse --external …` or `wise-browse …`) **only** when you explicitly need cloud Browserbase, Playwright CDP attach, or natural-language `act`/`expect`/`accept`/`auth` suites. Both engines are independent and can coexist in the same conversation.

## Workflow

1. Confirm the goal (open a site, click, extract, **assert**, or **accept** a page) and open it in **Wise's built-in browser** (`wise web open <url> --snapshot` or `wise browse open <url>`).
2. **DOM-first, zero routine screenshots** (10x–20x faster than `screenshot` + image viewing):
   - Use `wise web open <url> --snapshot`, `wise web fill @eN "text" --enter --snapshot`, `wise web click @eN --snapshot`, or `wise web inspect` to get enriched interactive `@eN` cards (titles, prices, links) AND concise page `excerpt` in ONE fast text call.
   - `click` and `fill ... --enter` automatically detect and follow newly opened tabs (`openedNewTab: true`) or same-tab navigations, so avoid redundant `wait --idle` or `tabs` calls.
   - When filling forms or running multiple steps, combine them into one `wise web batch '[...]'` call (with direct semantic targets `text=`, `placeholder=`, `label=`, `role=button:...`).
3. Prefer deterministic `assert` for tests. Use external `expect` / `accept` only for natural-language acceptance suites.
4. Only run `wise web screenshot` when the user explicitly requests a screenshot/visual inspection or when DOM lacks visual-only details (CAPTCHA, canvas, unlabeled images).

## Command map

```bash
wise browse open https://www.google.com
wise browse snapshot --interactive
wise browse snapshot --interactive --diff   # 增量对比，仅输出 +/- 变化行，大幅节省 Token
wise browse click @e3
wise browse fill @e2 "Wise" --enter
wise browse batch '[{"fill":"@e2","value":"Wise"},{"click":"@e3"},{"wait":300}]' --trace-on-fail
wise browse act "click the first search result"
wise browse extract "extract the page title"
wise browse get markdown
wise browse diagnostics [--clear]
wise browse trace --full
wise browse assert title contains Google
wise browse assert visible @e3
wise browse expect "页面有搜索框"
wise browse accept --url https://www.google.com --check "title contains Google" --check "visible css=input[name=q]"
wise browse accept --init login.accept.json
wise browse test --file ./login.accept.json
wise browse report
wise browse auth wait
wise browse auth save
wise browse auth status
wise browse screenshot --full
wise browse screenshot --som --jpeg --quality 75
wise browse status
wise browse get title --tab page-id
wise browse fill '#name' 'Wise' --tab page-id
wise browse mcp   # stdio MCP Server mode
wise browse help
```

The first command that needs a page auto-starts the shared browser using `~/.wise/stagehand-automation/config.json`. Later commands reuse the same window. Local mode **persists login state** in `~/.wise/stagehand-automation/profiles/<档案>` (default `default`). Turn this off in the top-right config if you need a clean session.

## Login state

Sites that need a logged-in user:

1. Keep「显示窗口」on. Open the login page (`wise browse open …`).
2. Ask the user to sign in in that window, then run `wise browse auth wait` (or `wise browse 等待登录`). It waits until the URL leaves `/login` or a session cookie appears, then saves a snapshot.
3. If the user already finished login, `wise browse auth save` (or「保存登录态」).
4. Later sessions reuse the Chromium profile automatically. Cloud / headless-without-profile can `wise browse auth load`.

```bash
wise browse auth status
wise browse auth save [档案名]
wise browse auth load [档案名]
wise browse auth wait [--timeout 180000]
wise browse auth clear [档案名]
```

Do not paste passwords into the CLI. Prefer the headed window or CDP attach to an already-logged-in Chrome.

Site aliases work without a full URL: `wise browse open 谷歌`, `open 百度`, `open github`. You can also forward the user's sentence: `wise browse 打开谷歌官网`, `wise browse 断言标题包含 Google`, `wise browse 验收当前页有登录按钮`.

## Automated testing

Deterministic. No model required.

- `assert title|url|text|html|value contains|equals|matches <expected>`
- `assert visible|hidden|checked <selector>`
- Chinese: `wise browse 标题应该包含 Google`, `wise browse 标题不能包含 Error`
- Failed asserts exit code `1` and include `passed: false` plus `actual` / `expected`.

## Automated acceptance

Natural-language checks need a model key (「浏览器设置 → 高级设置」). Mix them with asserts in a suite:

```json
{
  "name": "登录页验收",
  "url": "https://example.com/login",
  "screenshotOnFail": true,
  "retries": 1,
  "steps": [
    { "open": "https://example.com/login" },
    { "wait": { "selector": "css=form", "state": "visible", "timeout": 5000 } },
    { "assert": "title contains 登录" },
    { "assert": { "visible": "css=button[type=submit]" } },
    { "screenshot": true },
    { "expect": "页面有用户名和密码输入框", "soft": true }
  ]
}
```

`wise browse accept --init login.accept.json` writes that template. `wise browse accept --file login.accept.json` runs it and writes:

- `~/.wise/stagehand-automation/reports/<iso>-acceptance.json`
- sibling `.md` markdown
- `reports/latest.json` pointer

`wise browse report` / `wise browse 查看最近验收报告` prints the latest result without starting the browser. Failed suites still exit `1`. Soft asserts (`soft: true`) count as failures but do not stop the suite even with `stopOnFail`.

## Natural language

- 「打开谷歌官网」→ `wise browse open https://www.google.com`
- 「断言标题包含 Google」/「标题应该包含 Google」→ `wise browse assert title contains Google`
- 「验收当前页有登录按钮」→ `wise browse expect "当前页有登录按钮"`
- 「初始化验收套件」→ `wise browse accept --init login.accept.json`
- 「按套件验收 login.accept.json」→ `wise browse accept --file login.accept.json`
- 「查看最近验收报告」→ `wise browse report`
- 「点一下登录」→ `wise browse act "click the login button"`
- 「截一张图」→ `wise browse screenshot`
- 「等待登录」→ `wise browse auth wait`
- 「保存登录态」→ `wise browse auth save`

If the URL is ambiguous, pick the official homepage and say which URL you opened.

## Execution discipline

- When several agents share the browser, read `tab list`, then add `--tab <pageId>` to each page command (for example `get title --tab <pageId>` or `act "click Submit" --tab <pageId>`). The daemon selects the target and executes that command in one serialized operation. A missing/closed target fails before the action runs. This flag also makes that tab the current selection. Prefer stable page IDs over indices, which change when tabs close. `--tab` applies to page commands; session/auth/suite commands keep their existing scope.
- A daemon disconnect or timeout can occur after an action has started. Inspect the page before retrying a click, submission, or other mutation; the CLI does not automatically repeat uncertain actions.
- Read `wise browse tab list` before selecting a tab. Each row includes `index`, `pageId` (when the SDK provides it), and `active`. Prefer `tab switch <pageId>` / `tab close <pageId>` when available: indices change when tabs close. Both deterministic and AI operations use the selected tab. Use `tab new` if all tabs have been closed.
- `get url`, `status`, and `tab list` resolve asynchronous page URLs before returning JSON. `status` includes the selected `pageIndex` and `pageId`.
- Mouse scroll/drag, viewport, and load waits support the installed SDK as well as legacy Playwright-style pages. Coordinates must be finite and nonnegative; viewport dimensions must be positive integers. Never invent coordinates: inspect the current screenshot first.
- CDP config accepts a port (`9222`), an HTTP(S) endpoint, or a WS(S) debugger URL. Missing or invalid CDP configuration fails explicitly; fix it before retrying.
- RPC commands execute in arrival order within the shared process. Read each result before deciding the next action; this does not isolate separate agents into independent browser sessions.
- Screenshots are written to disk, including nested output directories; byte buffers are summarized rather than copied into JSON. Inspect the returned `path` to verify the result.
- Quote instructions and URLs.
- Run `wise browse help` when unsure of a subcommand; treat installed help as authoritative.
- Treat `passed: false` as a failed test/acceptance step; do not claim success.
- Cloud / Skills / Functions commands (`wise browse skills …`, `wise browse cloud …`) require the optional `browse` binary (`npm install -g browse`).
- If the CLI is missing, tell the user to open「浏览器设置」from the session-tools menu and click「一键安装」. After install, the current session can call `wise browse` (PATH already includes `~/.wise/bin`; login shells also get that directory appended).
- Do not start a second unrelated browser with ad-hoc Playwright/Puppeteer scripts when `wise browse` is available.
