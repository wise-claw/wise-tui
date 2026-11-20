# Wise Bot Workbench（参考并超越 Grok Bot 的本地持久智能体工作台）

本文档记录在 Wise 现有「全局智能体与自动化」底座上完整落地的 Bot Workbench 能力：对齐 Grok Bot 的核心闭环（独立命名智能体、多会话线程与自动化独立线程、固定计划/Webhook Routine、教学与技能沉淀、持久化工作区文件与内置浏览器、人工审批检查点与安全边界、蓝图分享与跨 Bot 协同），并结合 Wise 的多引擎/多模型切换与本地优先隐私架构做进一步增强。

## 核心能力与闭环

$$\text{角色模板 / 对话创建 / 蓝图导入} \rightarrow \text{多会话线程与五要素派单} \rightarrow \text{人工审批检查点} \rightarrow \text{沉淀为技能（SKILL.md）} \rightarrow \text{Cron / Webhook 独立线程 Routine} \rightarrow \text{脱敏蓝图分享}$$

| 模块 | 实现位置 | 核心能力 |
|---|---|---|
| **持久化数据层** | `src-tauri/migrations/061_bot_workbench.sql` | 新增 `agent_threads`、`agent_thread_runs`、`agent_approvals`；无损升级 `agent_automations` 支持 `cron`、`webhook`、`schedule_expr`、`webhook_token`、`skill_id`、`isolate_thread`，并为 `agent_automation_runs` 记录 `thread_id`。 |
| **固定计划 Cron + 本地 Webhook** | `src-tauri/src/collaboration/cron.rs`、`automations.rs`、`bridge.rs` | 本地时区 5 段 Cron 计算与校验；新增 `POST /v1/webhooks/{token}` 入口（支持 `X-Webhook-Event-Id` / `Idempotency-Key` 幂等防重放与密钥重置）；触发时自动创建独立会话线程并支持运行历史回看。 |
| **Bot Workbench 后端** | `src-tauri/src/collaboration/bot_workbench.rs`、`commands.rs` | 线程 CRUD 与历史隔离；严格路径围栏的工作区文件浏览/读写/导入/删除；智能体本地 `skills/*/SKILL.md` 管理与发布到 Wise 全局技能库；人工审批队列与「批准并自动继续」；自动剥离凭据/路径/Webhook 密钥的蓝图导出导入；跨 Bot 交接记录。 |
| **上下文隔离与安全边界注入** | `src-tauri/src/collaboration/context.rs`、`runtime.rs`、`agents.rs` | 线程级多轮对话上下文严格按 `threadId` 隔离；在 `AgentConfig` 上新增向后兼容的 `approvalPolicy`（平衡/严格/自主 + 敏感类别 + 自定义红线），自动注入系统提示并支持运行中调用 `wise-collab approval-request` / `approval-status`。 |
| **三栏智能体工作台 UI** | `src/components/Collaboration/agents/GlobalAgentWorkspace.tsx` 及 `Bot*` 组件 | 左栏可折叠多线程列表（筛选/搜索/置顶/重命名/归档/独立触发线程）；中栏支持内联审批卡片、五要素派单弹窗、一键「沉淀为技能」、内置浏览器快捷入口、语音与多引擎/模型切换；右栏 6 页签检查器（文件 / 自动化 / 技能 / 记忆 / 审批 / 协作）。 |
| **角色模板与蓝图分享** | `src/services/collaboration/botTemplates.ts`、`CollabAgentCreateModal.tsx`、`BotBlueprintModal.tsx` | 内置 6 个高频角色模板（总管协调员、深度调研助手、日报与信息分拣员、值守与巡检机器人、知识与 SOP 专家、网页自动化助手），可选同步生成默认暂停的推荐 Routine；支持导出/导入脱敏 `.blueprint.json`。 |

## 验证命令

```sh
# Rust 协作与 Bot Workbench + 数据库迁移测试
cargo test --manifest-path src-tauri/Cargo.toml --lib collaboration:: --quiet
cargo test --manifest-path src-tauri/Cargo.toml --lib wise_db::tests --quiet

# 前端类型检查与协作单测
bun ./node_modules/typescript/bin/tsc -p tsconfig.app.json --noEmit
bun test ./src/services/collaboration ./src/components/Collaboration/agents/globalAgentWorkspaceState.test.ts
```
