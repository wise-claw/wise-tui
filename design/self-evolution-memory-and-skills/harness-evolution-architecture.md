# 仓库会话自动沉淀与 Harness 自进化技术方案

> 本文基于 [README.md](./README.md) 扩展，覆盖 Wise 多引擎仓库会话（Claude / Codex RPC / DeepSeek / Cursor / OpenCode / Qoder）的自动静默沉淀、三层 Harness 资产（动态经验记忆 / 可复用技能库 / 受控仓库静态规则）、跨引擎统一注入与归因衰减闭环。

## 边界与复用原则

- **不修改、不耦合**现有「会话反馈神经网」（`sessionFeedbackLoop*` / `sessionFeedbackConfigPatch*`）。
- **不混用**协作智能体私有记忆（`repository_agent_memories`）。
- **复用公共基座**：SQLite 迁移体系（`wise_db.rs`）、多引擎只读 oneshot 执行器（`sessionEngineInvocation.ts`）、磁盘 `SKILL.md` 分类与校验（`skills/source.rs`、`claude_commands/project_skills.rs`）、越界安全写盘（`project_relative_files.rs`）、Artifact 审阅面（`ArtifactsPanel`）。

## 三层 Harness 资产与防膨胀路由

| 资产层 | 适用内容 | 存储与真理来源 | 生效方式 |
|---|---|---|---|
| **经验记忆库** | 模块级避坑、排障根因、验证命令、局部策略 | SQLite `experience_memories` + `experience_memory_revisions` | 按任务 + 涉及路径动态检索 Top-1~3 注入（≤ 600 tokens） |
| **可复用技能库** | 多步骤重复流程、脚本与检查清单 | 磁盘 `~/.wise/skills-drafts/` → `<repo>/.claude/skills/<id>/SKILL.md` | Claude 原生发现；非 Claude 引擎按 Level-1 目录渐进披露 |
| **仓库静态规则** | 仓库级长期红线、高频验证基线、架构约定 | `AGENTS.md` / `CLAUDE.md` / `.claude/rules/<slug>.md`（提案与审计存 `harness_rule_proposals`） | 高门槛准入 + SHA256 冲突检测 + Token 预算提醒 + 备份一键回滚 |

## 核心闭环

1. **多引擎轨迹摘要**（`src/services/trajectoryDigest.ts`）：以 `ClaudeSession.messages` 为统一主源，支持增量游标、密钥脱敏、纠偏信号与验证退出码提取。
2. **后台静默触发与门控**（`src/services/harnessEvolutionScheduler.ts`）：会话从 `running` 进入终态且通过本地价值过滤后防抖 15s，通过只读 oneshot 后台蒸馏；同时支持会话顶栏菜单手动补沉淀历史会话。
3. **Proposer / Decider 分离**（`src/services/harnessDistiller.ts` + `src-tauri/src/harness_evolution/`）：LLM 只产 `schemaVersion: 1` 结构化提案（最多 1 次 repair），Rust 单写者校验、去重、落库与原子写盘。
4. **跨引擎统一注入**（`src/services/evolvingContextExtras.ts`）：Claude 走 `--append-system-prompt`，Codex / Codex RPC 走原生 `systemContext`（developer instructions），其余引擎在首轮附带轻量运行时上下文，均不污染用户聊天展示。
5. **归因与防腐化**：每次注入写入 `harness_injection_attributions` 快照，会话终态后回写 `hit_count` / `helpful_count` / `harmful_count`；满足 `helpful >= 3 && harmful == 0` 晋升 `verified` 并可推荐升为静态规则，`harmful >= 2` 或 60 天零命中自动降权归档。

## 实施分期

- **P0**：`060_harness_evolution.sql` + `src-tauri/src/harness_evolution/`（单写者 CRUD、CAS、检索、草稿安装、规则白名单写盘与回滚、审计日志、单测）+ `src/services/harnessEvolution.ts`。
- **P1**：`trajectoryDigest` + `harnessDistiller` + `harnessEvolutionScheduler` + 跨引擎注入（Claude & Codex RPC 优先）+ `ArtifactsPanel`「Harness 进化」泳道 + 会话顶栏入口与轻提示胶囊。
- **P2–P4**：技能草稿 Diff 安装与跨引擎 Level-1 技能目录、静态规则晋升与预算守卫、全引擎注入对齐与归因衰减定时清理。
