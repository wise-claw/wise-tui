<p align="center">
  <img src="imgs/icon.png" alt="Wise" width="84" height="84" />
</p>

<h1 align="center">Wise</h1>

<p align="center">
  <strong>面向多引擎 AI Agent 的桌面研发工作台</strong>
</p>

<p align="center">
  将多仓工作区、多引擎会话、工作流编排、能力 Hub、自动化、远程入口与产物检查收拢到同一套本地优先的研发控制台
</p>

<p align="center">
  <a href="README.md">中文</a> · <a href="README.en.md">English</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <img src="imgs/home-full.png" alt="Wise 桌面 AI 研发工作台" width="920" />
</p>

---

## 为什么是 Wise

Wise 基于 **Tauri 2 + Rust** 构建，以本地 Git 仓库为上下文边界，连接 AI 会话、代码编辑、终端、Git、内置浏览器、桌面控制与远程通道。它的目标不是再做一个聊天窗口，而是让 AI 研发从零散对话进入**可执行、可观察、可复盘**的工程闭环：

<p align="center">
  <img src="imgs/architecture.svg" alt="Wise 桌面 AI 研发工作台架构" width="920" />
</p>

## 核心能力

### 1. 多仓工作区与研发上下文

- **单仓与多仓工作区**：支持单仓库快速开始，也支持将多个仓库组织为协作工作区，各仓库独立管理会话、执行环境、需求、定时任务与快捷操作。
- **一体化研发视图**：内置文件树、代码编辑器（支持行内 / 整列 Git Blame 追溯）、集成终端，以及分支、Diff、提交历史与 Worktree 管理。
- **上下文不流失**：将工作区备忘录、全局待办与需求派发直接留在仓库旁，减少在聊天工具与 IDE 之间的频繁切换。

### 2. 多引擎统一会话

在同一套工作台与分屏布局中并行运行、恢复和调度多个 AI 会话；支持富文本、`@` 文件 / 图片上下文、语音输入、自定义回复语言，以及沙箱与自动审批策略。支持自动发现本机原生 CLI 会话（Codex、DeepSeek Harness、Cursor ACP）并在侧栏直接以原生会话 ID 续接。

| 执行引擎 | 说明 |
| --- | --- |
| **Claude Code** | 默认研发会话，完整支持 MCP、Skills、Hooks 与插件生态 |
| **Codex RPC** | 基于 Codex App-Server JSON-RPC 的研发会话与原生会话续接 |
| **Cursor Agent** | Cursor Agent ACP 会话、模型选择与转录回看 |
| **DeepSeek Harness** | `dsh` ACP 会话、模型目录发现与自动化执行 |
| **Gemini CLI** | Gemini CLI 研发会话 |
| **OpenCode** | OpenCode 会话、模型切换与配置桥接 |
| **Qoder CLI** | Qoder CLI 流式研发会话 |

> 各引擎的可用性取决于本机已安装的 CLI 与账号配置。

### 3. HUD 置顶浮窗

无需切回主窗口，随时在编辑器、浏览器或终端上方以胶囊浮窗调用 AI，任务在后台持续运行。

<p align="center">
  <img src="imgs/HUD模式.png" alt="Wise HUD 置顶浮窗" width="680" />
</p>

- **全局唤起**：`⌥H / Alt+H` 进入或退出 HUD，`⌘⇧G / Ctrl+Shift+G` 吸附至指针位置，`⌥Z / Alt+Z` 快速聚焦输入框。
- **上下文速切**：在浮窗内直接切换仓库、会话、执行环境与模型，实时查看运行状态与 Git 增删统计。
- **研发快捷操作**：支持 `@` 文件、图片、截图、助手模板与 Git 快捷键（提交 `⌘⇧C`、提交并推送 `⌘⇧P`、拉取 `⌘⇧U`、代码审查 `⌘⇧R`）。

### 4. 能力 Hub、工作流与远程闭环

- **能力 Hub**：统一管理助手模板（支持表单与对话式创建/调整）、智能体群组、仓库 `.agents` 资产、MCP、Skills、Hooks、插件与扩展体系；内置自托管 SearXNG 联网搜索接入方案。
- **可视化工作流**：通过节点画布编排多阶段任务与多 Agent 并行执行，支持模板、执行快照、验收状态与失败重试。
- **定时自动化**：按仓库管理 Cron 定时任务、Mission、会话续跑与后台运行日志。
- **Channel 远程入口**：统一接入钉钉、飞书、企业微信、Telegram 与 WebSocket，实现远程派发、进度通知与结果回执。

### 5. 内置浏览器、桌面控制与页面监控

- **内置浏览器与网页自动化**：会话中的 Agent 可通过 `wise open` / `wise web` 与原生浏览器 MCP 工具直接操作内置网页；需要独立自动化验收与截图留档时，可通过 `wise browse` 接入本地、云端或 CDP 调试口。
- **原生桌面控制**：通过 CuaDriver MCP 接入本机窗口感知与交互，支持连接自检与系统权限诊断。
- **浏览器页面监控**：通过 CDP 或 [页面监控扩展](browser-extensions/wise-page-monitor/README.md) 采集 JS 异常、接口错误、Web Vitals、白屏、操作轨迹与截图证据，直接派发给 Agent 修复。

### 6. 产物检查、实时画布与代码审查

- **多格式产物与实时画布**：内置沙箱画布实时渲染 HTML、SVG 与 Markdown（支持多端视口切换、缩放与源码编辑，聊天回复也可直接打开画布），并支持 PDF、Word（`.docx`）、Excel、PPT（`.pptx`）与 Diff 的面板内直接预览。
- **集成代码审查**：默认接入 [Open Code Review](https://github.com/alibaba/open-code-review) CLI（保留 Agent 审查选项），支持暂存区、未提交改动与相对主干审查、按仓配置推送前策略及报告导出。

---

## 快速开始

### 环境要求

- [Bun](https://bun.sh)（版本以 `package.json` 的 `packageManager` 为准，当前为 `bun@1.3.5`）
- Rust stable 与对应平台的 [Tauri 2 前置依赖](https://v2.tauri.app/start/prerequisites/)
- 至少一个已安装并登录的本地 Agent CLI（如 Claude Code、Codex、Cursor Agent、DeepSeek Harness 等）

### 安装与运行

```bash
# 安装依赖
bun install

# 启动桌面开发模式
bun run tauri:dev

# 运行测试
bun test

# 本地构建桌面安装包（正式发布使用 bun run tauri:build:release）
bun run tauri:build

# 本地构建 app 包并直接替换 /Applications/Wise.app（可传目标路径，如 bun run tauri:replace -- /path/Wise.app）
bun run tauri:replace
```

构建产物默认输出至 `src-tauri/target/release/bundle/`；如需跳过前端缓存强制重建，可执行 `bun run build:force` 或在桌面打包时设置 `WISE_BUILD_FORCE=1`。

### 首次使用

1. 在欢迎页选择**添加仓库**（单仓）或创建**多仓工作区**。
2. 在执行环境设置中确认本机已就绪的 Agent CLI 与默认引擎。
3. 新建会话开始研发，或按需在能力 Hub 中配置助手、MCP、Skills 与远程 Channel。

---

## 技术栈与本地数据

| 层级 | 技术选型 |
| --- | --- |
| **桌面底座** | Tauri 2、Rust |
| **前端界面** | React 19、TypeScript、Vite、Ant Design |
| **编辑与渲染** | Monaco Editor、Tiptap、xterm.js、Mermaid、pdf.js |
| **工作流编排** | `@antv/x6`、Wise Workflow Runtime |
| **本地持久化** | SQLite、本地配置与运行快照 |

- **数据目录**：应用数据（数据库、仓库注册、会话与运行记录、监控证据）默认保存在本机 `~/.wise/`。
- **扩展目录**：全局扩展位于 `~/.wise/extensions/`，仓库级扩展位于 `<仓库>/.wise/extensions/`。
- **安全与权限**：Agent 的文件、命令与网络权限由对应 CLI、沙箱策略、Wise 权限配置与扩展声明共同约束；请勿将 API Key 提交至代码仓库。

## 延伸文档

| 主题 | 文档 |
| --- | --- |
| 群组与智能体 CLI | [docs/cli/collaboration.md](docs/cli/collaboration.md) |
| 自托管联网搜索（SearXNG） | [docs/guides/web-search.md](docs/guides/web-search.md) |
| Chrome 页面监控扩展 | [browser-extensions/wise-page-monitor/README.md](browser-extensions/wise-page-monitor/README.md) |
| 完整版本变更 | [CHANGELOG.md](CHANGELOG.md) |

## 开发约定与许可证

- 统一使用 **Bun** 管理依赖，保持 `bun.lock` 为唯一锁文件；项目规范见 `.trellis/spec/`。
- 欢迎提交 Issue 与 PR，本项目基于 [Apache License 2.0](LICENSE) 开源。
- 感谢 [Tauri](https://tauri.app)、[React](https://react.dev)、[Ant Design](https://ant.design)、[Claude Code](https://code.claude.com) 及所有贡献者。
