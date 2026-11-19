# 自进化方案（一）：记忆 / 经验沉淀 与 技能库

> 本文只覆盖「记忆 / 经验沉淀」和「技能库」两个方向。
> **边界：不依赖、不修改现有「会话反馈神经网」（`sessionFeedbackLoop*` / `sessionFeedbackConfigPatch*`）**。那条链路保持原样，本文设计的两个子系统可独立启用、独立关闭。
> 但会复用 Wise 已有的**基础设施**：轨迹解析、受控验证、SQLite + revision、磁盘 `SKILL.md` 格式、统一注入点。这些是存储 / 格式 / 观测基座，不属于反馈链路。

## 0. 为什么这样切

两个方向解决的是不同问题，不要混成一套机制：

| 方向 | 沉淀的是什么 | 类比 | 主要收益 |
|---|---|---|---|
| 记忆 / 经验沉淀 | 「什么情况下该怎么做」的**策略 / 教训**（文本） | ReasoningBank、AWM | 少重复犯同类错，少走弯路 |
| 技能库 | 「怎么做这件事」的**可执行流程 + 脚本**（`SKILL.md` 目录） | Anthropic Agent Skills、Voyager | 把一次性成功变成可复用能力 |

两者的共同点是**闭环**：轨迹 → 判定 → 蒸馏 → 审阅 → 注入 → 效果归因 → 强化 / 衰减。差别在于产物形态和生效方式。

学界共识（arXiv:2508.07407、TMLR `2507.21046`、ReasoningBank `2509.25140`）与本文一致：**冻结模型权重，只改外部状态**；**可靠 verifier 比进化机制本身更关键**；**检索质量 > 数量**（ReasoningBank 默认 top-1，top-4 反而从 49.7% 掉到 44.4%）。

---

## 共享基座（两个方向都依赖，先做）

这是两个方向的公共前置，单独成层，避免各建一套。

### B1. 会话轨迹解析（已有，直接用）

- `src/utils/sessionTraceJsonl.ts`、`src/utils/claudeSessionTrajectorySequence.ts`：解析 JSONL 成有序事件序列。
- `src/utils/skillToolPart.ts`：`isSkillToolPart()` 识别技能调用事件（`skill.load` / `SKILL.md` 读取）。
- `src/utils/sessionInsights.ts`：已有工具调用、错误、重试等洞察信号。

新增一个统一入口 `src/services/trajectoryDigest.ts`，把一次会话压成「蒸馏输入」：`{ goal, events[], toolCalls[], skillLoads[], errors[], repoDiff, verdict }`。两个方向的蒸馏器都消费它。

### B2. 成功 / 失败判定（关键，决定蒸馏质量）

优先级从硬到软：

1. **受控验证**：复用 `src-tauri/src/collaboration/verification.rs` 的退出码 / commit / dirty 结果。只认受控验证，**不采信 agent 自述**。
2. **用户目标达成**：从会话末态 + `goal` 由 LLM-as-Judge 给二值判定（ReasoningBank 证明判据 ~70% 准确率仍鲁棒）。
3. 两者都没有 → 标记 `verdict=unknown`，**不进入蒸馏**（宁缺毋滥，防止把不确定轨迹当经验）。

### B3. 统一注入点（关键，决定能否跨引擎生效）

现状：`src/services/claudeSpawnExtras.ts:132-158` 的 `buildClaudeSpawnExtrasFromAssistantRuntime()` 只组装 `allowedTools / appendSystemPrompt / mcpConfigPath`；`:160` 起的 `mergeFeedbackLoopHabitsIntoSpawnExtras()` 属于反馈链路，本文不碰。

新增 `src/services/evolvingContextExtras.ts`：产出独立的 `appendSystemPrompt` 片段（经验记忆块 + 技能目录块），在现有 spawn extras 组装处合入。要求覆盖 Claude / Codex / Cursor / Gemini / OpenCode 多引擎（各 adapter 的 spawn 参数要能带 `appendSystemPrompt` 或等价字段）。

### B4. 审阅与审计（产品面，符合 AGENTS.md）

两个方向的产物都**不直接生效**，先进入 Artifact 审阅：复用 `src/components/ArtifactsPanel/` 形态，新增「经验候选」「技能草稿」两类，用户批准后才注入 / 安装。每次自动蒸馏、提升、衰减都写审计日志（参考 `feedbackAutomationAuditLog.ts` 的模式，但独立实现）。中文标签。

---

## 方向一：记忆 / 经验沉淀

### 1. 设计原则

ReasoningBank 式「存教训，不存日志」：

- 存**策略**而非原始轨迹（Synapse 式轨迹记忆噪音大、难迁移）。
- **失败同样蒸馏**成反面教训（pitfall）。AWM 只学成功，ReasoningBank 实验显示加入失败轨迹后 46.5% → 49.7%，而轨迹记忆 / 工作流记忆反而下降。
- 记忆条目三段式：`title`（策略名）/ `description`（一句话）/ `content`（1–3 句推理或操作要点）。
- 检索默认 **top-1 ~ top-3**，宁精勿多。

### 2. 为什么不复用 `repository_agent_memories`

| 现有协作记忆 | 本方案经验记忆 |
|---|---|
| 绑定 `agent_id`（dedupe 唯一索引含它），检索强制 agent 隔离 | 跨 agent 复用，按 scope（仓库 / 项目 / 全局）隔离 |
| 无 `session_id`，来源只有 agent 自报（最多 10 条） | 来源是轨迹自动蒸馏，带 `sourceSessionId` |
| `candidate` 永不注入（`context.rs:223`） | candidate 是审阅态，approved 后可注入 |
| 提升需 `requirement_id` + evidence + 需求验收 | 提升靠「被复用且任务成功」的归因 |

强行合表会改 dedupe 语义、污染 `tests.rs:1672-1699` 等现有测试，违背「不删除现有能力」。**结论：新建独立子系统，检索层在 B3 统一。**

### 3. 数据结构（新表，迁移 `060_experience_memory.sql`）

`experience_memories`：

- `id`, `scope`（`agent` / `repository` / `project` / `global`）, `scope_key`
- `kind`（`strategy` / `pitfall` / `fact`）, `outcome`（`success` / `failure` / `unknown`）
- `title`, `description`, `content`
- `evidence_json`（来源轨迹片段 / commit / 验证输出）
- `source_session_id`, `source_attempt_id`
- `trust`（`candidate` / `approved` / `verified`）, `revision`
- `dedupe_key`（`sha256(scope|kind|normalized title)`）
- `helpful_count`, `harmful_count`, `hit_count`, `last_hit_at`
- `expires_at`, `deleted_at`, `created_at`, `updated_at`

另建 `experience_memory_revisions`（复用现有修订表模式：不可变、CAS revision）。

Rust 模块 `src-tauri/src/experience_memory.rs`：CRUD（带 `expected_revision` CAS）、`retrieve(query, scope, topK)`、`consolidate(candidates)`（去重 / 合并 / 衰减）。命令注册进 `lib_impl.rs`，前端 service `src/services/experienceMemory.ts`（遵循「组件不直接 invoke」的 `CLAUDE.md` 规则）。

### 4. 蒸馏流程（核心）

```
会话结束 / Automation 定时
  → B1 轨迹摘要 trajectoryDigest
  → B2 判定 verdict（硬验证优先，无信号则跳过）
  → LLM Extractor：
       成功轨迹 → 最多 3 条 strategy
       失败轨迹 → 最多 3 条 pitfall（"先做 X 否则会 Y"）
  → consolidate：
       embedding / 关键词相似度 > 阈值 → 合并（revision+1），否则新增
  → 写入 experience_memories，trust=candidate
  → Artifact 审阅 → approved → 可被检索注入
```

- Extractor 用结构化输出（遵循 `design/llm-structured-decision-pipeline`：schema 门闸 + Decider/Proposer 分离），落库由 Rust 单点提交。
- pitfall 与 strategy 分池存储，注入时都带上，但 pitfall 用「避免……」措辞。

### 5. 检索与注入

- query = 当前任务目标文本；`retrieve` 用 embedding 相似度（可选关键词兜底），默认 top-1，最多 3。
- 注入块（B3）模板：

```
## 历史经验（仅供参考，与仓库现状冲突时以仓库为准）
- [策略] <title>：<content>
- [教训] <title>：<content>
```

- 只注入 `trust=approved/verified` 且未过期、未软删的条目。

### 6. 验证与防污染

- **归因**：注入后记录本次注入的记忆 id + revision 到会话快照（参考 `context.rs:281` 的 `{id, revision}` 快照模式）。任务成功 → 命中条目 `helpful_count+1`；失败 → `harmful_count+1`。
- **提升**：`helpful_count ≥ 3` 且 `harmful_count == 0` → `verified`。
- **衰减**：`harmful_count ≥ 2` 或长期未命中 → 降权 / `expires_at`，不物理删除。
- **对抗目标黑客**：留出一组固定回归任务，任何经验只有在留出集上不降级才允许 verified；记忆本身不改评估器。
- **冲突**：明确「仓库现状优先」，经验是提示不是事实。

### 7. 分阶段

- P0：新表 + Rust CRUD + 迁移 + 单测（复用 `tests.rs:1672-1699` 的测法）。
- P1：trajectoryDigest + Extractor + consolidate + 审阅 UI。
- P2：检索注入（先 Claude 引擎）+ 归因。
- P3：多引擎注入 + 衰减 / 留出集验证。

---

## 方向二：技能库

### 1. 设计原则

Anthropic Agent Skills 的三层渐进披露 + Voyager 的技能库增长：

- **技能即磁盘 `SKILL.md` 目录**，真理来源是文件，不是 DB。现有 `classify()`（`skills/source.rs:54-97`）已支持 `~/.wise/skills`、`~/.claude/skills`、`~/.codex/skills` 等多来源，直接复用。
- frontmatter 只需 `name` + `description`；现有解析器 `parse_skill_md_frontmatter_description()`（`claude_commands/project_skills.rs:141-235`）已处理块标量 / 引号 / 回退，直接用。
- 三层披露：Level 1 = name+description 常驻；Level 2 = body 触发时加载；Level 3 = `reference/` + `scripts/` 按需读。确定性工作交给脚本，不靠 LLM token 生成。
- **description 决定一切**：技能能不能被正确选中，只取决于 description 是否写清「做什么 / 何时用 / 硬约束」。

### 2. 三种演化操作

| 操作 | 触发 | 产物 |
|---|---|---|
| 蒸馏 Distill | 某流程重复出现且成功，或用户显式要求「记住这个流程」 | 新 `SKILL.md` 草稿 |
| 修订 Refine | 技能被调用后任务失败；或轨迹显示 agent 加载技能后又绕过它 | 现有 `SKILL.md` 的 update |
| 淘汰 Retire | 长期未用 / selection accuracy 低 / 执行成功率低 | 移出生效目录，归档到草稿库 |

### 3. 蒸馏流程

```
成功轨迹（含 skill load 事件 / 重复 tool 序列 / 脚本）
  → trajectoryDigest
  → LLM Proposer：生成 SKILL.md 草稿
       frontmatter: name + description（做什么/何时用/约束）
       body: 角色 → 边界(绝对措辞 Never/Only) → 执行步骤 → 示例
       复杂内容拆到 reference/ + scripts/
  → schema 门闸：name 合法（validate_claude_skill_name, ≤128 ASCII）、description 非空、body < 2k token
  → 落草稿库 ~/.wise/skills/{id}/（Custom 分类，不生效）
  → Artifact 审阅（diff 预览）→ 批准后安装到 .claude/skills/{id}/
```

落盘复用 `write_project_relative_file_blocking()`（`project_relative_files.rs:381-416`，已支持自动建目录 + 4MB 上限 + 越界校验）。**但审阅 / 落盘逻辑独立实现，不调用 `sessionFeedbackConfigPatchApply`**（那是反馈链路）。

### 4. 注入与渐进披露（补 Wise 现状的缺口）

现状缺口：`runtime_resolver.rs:156-170` 的 skill bundle 只含 `{id, sourcePath, label}`，无全文；`claudeSpawnExtras.ts:131-158` 根本不注入 skill；只有产物助手 Brief（`assistantArtifactBrief.ts:118-133`）全文注入。即 Wise 侧没有通用渐进披露。

补齐方案：

- **Claude 引擎**：技能写到 `.claude/skills/{id}/SKILL.md` 后，靠 Claude Code 原生发现即可（Level 1 常驻 + Level 2/3 按需），无需重复注入全文。
- **其他引擎（Codex / Cursor / Gemini / OpenCode）**：新增 `src/utils/skillCatalogPrompt.ts`，把已启用技能的 **name + description 目录**（仅 Level 1）注入到 B3 的统一块，body 由 agent 按需读取文件路径。这是「通用技能目录」，不塞全文。
- 产物助手 Brief 的全文注入保持不变（它是特定流程的既有能力，不删）。

### 5. 技能质量评估

从轨迹统计（复用 `skillToolPart.ts` + `sessionTraceJsonl.ts`）：

- **selection accuracy**：应该被选中的任务里，技能被正确加载的比例。低 → 修订 description（触发词不清 / 太泛）。
- **execution correctness**：技能被加载后任务成功的比例。低 → 修订 body / 脚本。
- **confusability**：技能增多后互相误触发的速率。近似技能合并，项目级技能数设上限。
- 用 frozen 评测集做回归，任何技能版本只有在评测集上不降级才允许生效。

### 6. 审阅与版本

- 草稿库 `~/.wise/skills/` 用内容寻址快照做版本（`{id}/.snapshots/{sha}/`），支持 diff / 回滚。
- SkillsHub（`src/components/SkillsHub/SkillsHub.tsx`）新增「草稿」tab：diff 预览、批准 / 拒绝、启用 / 停用、版本历史。符合 AGENTS.md「单平台控制折叠进中立 Hub 表面、中文标签」。
- 现有 SkillsHub 的注册表安装 / 外部导入 / extension 只读三种模式保持不变。

### 7. 分阶段

- P0：复用现有 SKILL.md 格式与扫描；新增草稿库隔离 + 审阅 UI 骨架。
- P1：Distill 流程 + schema 门闸 + 落草稿库。
- P2：技能目录注入（多引擎）+ selection/correctness 评估。
- P3：Refine / Retire + confusability 控制 + 版本回滚。

---

## 两个方向如何协同

- 共享 B1 轨迹摘要、B2 判定、B3 注入、B4 审阅。
- 经验记忆里记录「哪次用了哪个技能」，技能评估里引用「注入了哪些经验」——双向归因，但存储独立。
- 都通过 Artifact 审阅面暴露，都默认关闭、按硬验证结果灰度。

## 明确不做的事

- 不改模型权重（SEAL / Agent0 / Absolute Zero 类）。
- 不自改 Agent 架构 / harness 代码（DGM / SICA 类）。
- 不碰现有反馈神经网，也不把两者接成它的子模块。
- 不建第二个记忆真理来源库来存技能内容；技能始终是磁盘 `SKILL.md`。
