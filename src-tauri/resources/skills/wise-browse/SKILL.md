---
name: wise-browse
description: "Use wise browse for requested browser operations, automated tests, and page acceptance. Do not initiate browser acceptance solely because a page was changed."
---

# Wise Browse Skill

Use `wise browse` (alias `wise-browse`) for all in-session browser automation, including **automated testing** and **acceptance checks**. The Wise session-tools menu has a separate「浏览器设置」entry, which is **configuration only** (local/cloud/CDP, CLI install; window/login/model settings are under「高级设置」).「桌面控制设置」is a separate entry for native apps. Do not tell the user to operate the page from that icon.

## 在 Wise 内置浏览器打开与自动刷新网页（给用户看）

When the user just wants a page opened or refreshed **inside Wise** — a link, a doc, a local dev server, or the result of your work — use `wise open` / `wise reload`, **not** `wise browse open`:

```bash
wise open https://example.com
wise web open https://example.com   # 等价写法
wise open localhost:5173            # 本地服务
wise open localhost:5173 --reload --interval 5  # 打开/聚焦并刷新，同时开启每 5 秒自动刷新
wise open example.com               # 裸域名自动补 https
wise open 谷歌官网                   # 无主机特征的输入转搜索
wise open about:blank               # 新标签页

wise reload                         # 立即刷新当前活跃的内置浏览器页面（不抢焦点）
wise refresh                        # 等价别名
wise reload localhost:5173          # 刷新指定 URL 的标签页（未打开时自动打开）
wise reload --all                   # 刷新全部已打开的内置浏览器标签页
wise reload --interval 10           # 立即刷新并开启每 10 秒定时自动刷新
wise reload --off                   # 关闭当前标签页的定时自动刷新
```

This operates on the **内置网页标签页** in the Wise main window (`wise open` focuses the window; `wise reload` refreshes silently without stealing focus unless `--focus` is passed). It does **not** start the automation Chromium and has no `snapshot` / `assert` / `screenshot` / `act` capability. Use `wise browse …` when you need to inspect, click, assert, or screenshot a page. Both commands are independent and can be used in the same conversation.

Programmatic forms:
- `wise-collab ui open-web '{"url":"https://example.com","focus":true,"reload":false,"intervalSeconds":10}'` returns `{"ok":true,"data":{"opened":true,"url":"...","focused":true,"reload":false,"intervalSeconds":10}}`.
- `wise-collab ui reload-web '{"url":"https://example.com","all":false,"focus":false,"intervalSeconds":10}'` returns `{"ok":true,"data":{"reloaded":true,"all":false,"focused":false,"url":"...","intervalSeconds":10}}`.

## Workflow

1. Confirm the goal (open a site, click, extract, **assert**, or **accept** a page).
2. Prefer **deterministic `@ref` flow** (no extra LLM key, faster and more stable than CSS selectors or `act`):
   - Run `wise browse snapshot --interactive` to get compact `@e1`, `@e2` element refs.
   - Use `@eN` directly in `click`, `fill`, `select`, `type`, `get`, `assert`, or `batch`.
   - When filling forms or running multiple steps, combine them into one `wise browse batch '[...]'` call.
3. Prefer deterministic `assert` for tests. Use `expect` / `accept` for natural-language acceptance.
4. After navigation or a failed check, `wise browse screenshot --full` or rely on suite `screenshotOnFail`.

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
