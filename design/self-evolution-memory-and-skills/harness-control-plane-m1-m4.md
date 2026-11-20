# 跨引擎 Harness 工程与自进化中枢（M1–M4 架构与接口设计）

> 本文在 [README.md](./README.md) 与 [harness-evolution-architecture.md](./harness-evolution-architecture.md) 已落地的 P0–P1 基础（`060_harness_evolution.sql`、`src-tauri/src/harness_evolution/`、`src/services/harnessEvolution*.ts`、`src/components/HarnessEvolution/`）之上，定义 M1–M4 四个演进阶段的总体架构、数据模型、Tauri IPC 契约与验收标准。

## 1. 背景与现状断层

Wise 已具备 7 个执行引擎、本地 Git/Worktree、Open Code Review CLI、`wise browse`、页面监控及三层 Harness 资产（经验记忆 / 技能草稿 / 静态规则提案），但当前闭环仍存在 4 个关键断层：

1. **归因停留在软判断**：`src/services/harnessEvolutionScheduler.ts` 目前将 `status === "completed"` 且存在助手文本的会话一律结算为 `helpful`，缺少客观验证证据，存在错误经验自我强化（self-poisoning）风险。
2. **技能缺少指标与退化闭环**：`harness_injection_attributions` 已预留 `asset_kind = "skill"`，但 `evolvingContextExtras.ts` 仅记录经验快照，`attribution.rs` 未结算技能命中、实际加载率与验证通过率。
3. **跨引擎规则同步与路径召回不完整**：`rules.rs` 白名单仅覆盖 `AGENTS.md` / `CLAUDE.md` / `.claude/rules/*.md`（未覆盖 Cursor `.cursor/rules/*.mdc` 等）；`evolvingContextExtras.ts` 路径提取正则硬编码目录前缀，在非标准目录结构仓库中易漏召回。
4. **缺少留出集回归与多引擎评测台**：经验晋升、技能安装与静态规则修订前缺少自动化回归门禁；7 引擎并存但缺少客观对比与数据驱动路由。

## 2. 边界与工程原则

- **零破坏兼容**：不修改、不耦合现有 `sessionFeedbackLoop*` 与 `repository_agent_memories`；`collaboration/verification.rs` 对外行为保持不变。
- **单写者与非阻塞 IPC**：所有 SQLite 写入与仓库文件写盘由 Rust `src-tauri/src/harness_evolution/` 单写者负责，所有 Tauri 命令使用 `async` + `spawn_blocking`（文件/进程 IO 不持有 `WiseDb` 锁）。
- **前端分层约束**：React 组件不直接调用 `invoke`，统一经 `src/services/harness*.ts` 封装；变更通知复用 `wise-harness-evolution-changed` 事件。
- **可审计与可回滚**：任何规则同步、技能变更、验证门闸与 Arena 合入操作均写入 `harness_audit_logs`，写盘前保留原子备份。

## 3. 总体架构（四层闭环）

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 2: Portable Harness Compiler (M2)                                  │
│  规范源 (Experience / Skill / Rules) → 编译/注入 7 引擎 + 通用路径召回      │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    ↓
┌───────────────────────────────────────────────────────────────────────────┐
│  Execution Substrate (已有 7 引擎 + Worktree 隔离)                         │
│  单会话执行  /  M3 Eval Worktree  /  M4 Multi-Engine Arena 并行竞速        │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    ↓
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 1: Repo Verification Gate (M1)                                     │
│  Command (退出码/超时) + Open Code Review (严重度) + wise browse (断言)    │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    ↓
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 3: Hard Attribution & Skill Telemetry (M1 + M2)                    │
│  硬证据驱动 experience 晋升/衰减 + skill 选择率/通过率统计与 Refine/Retire │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    ↓
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 4: Frozen Eval Gate & Multi-Engine Arena (M3 + M4)                 │
│  留出集回归防负优化 + 跨引擎质量/耗时/成本对比卡 + 仓库引擎路由画像         │
└───────────────────────────────────────────────────────────────────────────┘
```

### 模块映射总览

| 阶段 | 新增/改造 Rust 模块 | SQLite 迁移 | 前端服务与 UI |
| --- | --- | --- | --- |
| **M1** | `src-tauri/src/verification_runner.rs`（公共抽出）<br>`src-tauri/src/harness_evolution/verifier.rs` | `063_harness_verification_gate.sql`（注：`061`/`062` 已占用） | `src/services/harnessVerification.ts`<br>改造 `harnessEvolutionScheduler.ts`、`HarnessEvolutionReviewPanel.tsx` |
| **M2** | `src-tauri/src/harness_evolution/compiler.rs`<br>扩展 `attribution.rs`、`skills.rs`、`rules.rs` | `064_harness_skill_telemetry_and_compiler.sql` | `src/services/harnessCompiler.ts`<br>升级 `evolvingContextExtras.ts`、`HarnessEvolutionReviewPanel.tsx` |
| **M3** | `src-tauri/src/harness_evolution/eval_gate.rs` | `065_harness_eval_gate.sql` | `src/services/harnessEvalGate.ts`<br>评审面板新增「回归门禁」页签 |
| **M4** | `src-tauri/src/harness_evolution/arena.rs` | `066_harness_multi_engine_arena.sql` | `src/services/harnessArena.ts`<br>会话/任务入口新增「多引擎对比」抽屉 |

---

## 4. M1：仓库级硬验证门闸与真实归因闭环

### 4.1 公共验证执行器抽出

将 `src-tauri/src/collaboration/verification.rs` 中与协作需求无关的底层能力抽离至 `src-tauri/src/verification_runner.rs`：

- `execute_command_blocking(cwd, command, timeout_ms) -> Result<CommandRunOutcome, String>`（保留进程组隔离 `process_group(0)`、`SIGKILL` 超时强杀、256KB 环形输出尾缓冲、`CI=1` 环境）。
- `git_head(cwd)`、`git_dirty(cwd)`、`git_changed_files(cwd)`。
- `collaboration/verification.rs` 改为薄封装调用 `verification_runner`，确保现有单测与协作交付校验零回归。

### 4.2 数据模型（`061_harness_verification_gate.sql`）

```sql
CREATE TABLE IF NOT EXISTS repo_verification_profiles (
    repository_path TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_run_on_session_settled INTEGER NOT NULL DEFAULT 0,
    checks_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_verification_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    session_id TEXT,
    trigger_kind TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'session_settled' | 'eval' | 'arena'
    cwd TEXT NOT NULL,
    head_commit TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    required_failed_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    checks_result_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_verification_runs_repo_session
    ON harness_verification_runs(repository_path, session_id, created_at DESC);

ALTER TABLE harness_injection_attributions ADD COLUMN evidence_source TEXT NOT NULL DEFAULT 'soft';
ALTER TABLE harness_injection_attributions ADD COLUMN verification_run_id TEXT;
```

### 4.3 声明式 Check 契约

```ts
export type VerificationCheckKind = "command" | "ocr" | "browse";

export interface VerificationCheckSpec {
  id: string;
  label: string;
  kind: VerificationCheckKind;
  enabled: boolean;
  required: boolean;
  timeoutMs: number;
  // kind === "command"
  command?: string;
  // kind === "ocr"（复用 open_code_review_run）
  ocrScope?: "staged" | "uncommitted" | "branch";
  ocrMaxBlockingSeverity?: "critical" | "high" | "medium";
  // kind === "browse"（复用 wise browse / stagehand）
  browseScriptPath?: string;
}

export interface VerificationCheckResult {
  checkId: string;
  label: string;
  kind: VerificationCheckKind;
  required: boolean;
  passed: boolean;
  skipped: boolean;
  exitCode?: number | null;
  durationMs: number;
  summary: string;
  outputTail?: string;
}
```

- **默认基线探测**：首次打开仓库验证配置时，后端只读扫描 `package.json`（`test` / `typecheck` / `build`）、`Cargo.toml`（`cargo check` / `cargo test`）、`pyproject.toml`（`pytest`）、`go.mod`（`go test ./...`），生成未启用的候选 Check 列表供一键勾选。

### 4.4 硬归因分级策略

改造 `attribution.rs` 与 `harnessEvolutionScheduler.ts`：

| 证据来源（`evidence_source`） | 触发条件 | 归因结果（`outcome`） | 对经验状态的影响 |
| --- | --- | --- | --- |
| `hard_gate` | 关联的 `harness_verification_runs.passed == 1` | `helpful` | `hit_count + 1`、`helpful_count + 1`；满足 `helpful >= 3 && harmful == 0` 晋升 `verified` |
| `hard_gate` | 关联的 `harness_verification_runs.passed == 0` | `harmful` | `hit_count + 1`、`harmful_count + 1`；满足 `harmful >= 2` 自动降权归档，同时触发 `pitfall` 蒸馏 |
| `soft` | 无硬验证结果，仅会话正常结束 | `neutral` | 仅 `hit_count + 1`，**不累加 `helpful_count`，不推进 `verified`** |
| `soft` | 会话明确报错中断（`status === "error"`） | `harmful` | `hit_count + 1`、`harmful_count + 1` |

### 4.5 Tauri IPC 命令契约（M1）

| 命令名 | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- |
| `harness_detect_verification_checks` | `{ repositoryPath }` | `VerificationCheckSpec[]` | 只读探测仓库默认验证命令 |
| `harness_get_verification_profile` | `{ repositoryPath }` | `RepoVerificationProfile` | 读取仓库验证门闸配置 |
| `harness_save_verification_profile` | `{ input: SaveVerificationProfileInput }` | `RepoVerificationProfile` | 保存门闸配置并写审计日志 |
| `harness_run_verification_gate` | `{ input: RunVerificationGateInput }` | `HarnessVerificationRun` | 在锁外执行门闸（支持 `cwdOverride` 供 Worktree 复用），落库并可选结算关联 `sessionId` 的归因 |
| `harness_list_verification_runs` | `{ repositoryPath, sessionId?, limit? }` | `HarnessVerificationRun[]` | 查询验证运行历史 |

### 4.6 M1 验收标准

- 仓库可一键探测并保存至少 1 条命令检查与 1 条 OCR 检查；执行超时能完整清理子进程组。
- 仅对话完成、未跑硬验证时，经验条目的 `helpful_count` 保持不变（`evidence_source = 'soft'`）。
- 硬验证通过/失败后，能正确回写 `harness_injection_attributions.verification_run_id` 并驱动经验晋升或衰减；`RepoHarnessHealthSummary` 新增 `hardVerifiedAttributionRatio` 指标。

---

## 5. M2：技能归因闭环与跨引擎 Harness 编译器

### 5.1 技能遥测与退化闭环

#### 数据模型（`062_harness_skill_telemetry_and_compiler.sql`）

```sql
CREATE TABLE IF NOT EXISTS harness_skill_metrics (
    repository_path TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    catalog_injected_count INTEGER NOT NULL DEFAULT 0,
    actual_loaded_count INTEGER NOT NULL DEFAULT 0,
    hard_pass_count INTEGER NOT NULL DEFAULT 0,
    hard_fail_count INTEGER NOT NULL DEFAULT 0,
    last_loaded_at INTEGER,
    lifecycle_status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'refine_suggested' | 'retire_suggested' | 'retired'
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repository_path, skill_id)
);

CREATE TABLE IF NOT EXISTS harness_compiler_targets (
    repository_path TEXT NOT NULL,
    target_engine TEXT NOT NULL,      -- 'claude' | 'codex' | 'cursor' | 'deepseek' | 'opencode' | 'gemini' | 'qoder'
    target_rel_path TEXT NOT NULL,    -- 如 'CLAUDE.md' | 'AGENTS.md' | '.cursor/rules/wise-harness.mdc'
    enabled INTEGER NOT NULL DEFAULT 0,
    last_compiled_sha256 TEXT,
    last_compiled_at INTEGER,
    PRIMARY KEY (repository_path, target_engine, target_rel_path)
);
```

#### 采集与结算链路

1. **注入记录**：`evolvingContextExtras.ts` 在为非 Claude 引擎注入 Level-1 技能目录时，同步把已展示的 `skill` 列表写入 `harness_injection_attributions`（`asset_kind = 'skill'`）。
2. **实际加载识别**：`trajectoryDigest.ts` 复用 `skillToolPart.ts` 提取本会话实际读取/调用的 `loadedSkillIds`，在会话结算时传给后端。
3. **健康判定与动作**：
   - `catalog_injected_count >= 10 && actual_loaded_count / catalog_injected_count < 0.05` → 标记 `refine_suggested`（提示 description 触发词不清或过泛）。
   - `actual_loaded_count >= 3 && hard_fail_count / (hard_pass_count + hard_fail_count) >= 0.5` → 标记 `refine_suggested` 或 `retire_suggested`。
   - 评审面板支持针对异常技能一键发起「蒸馏修订（Refine）」或「归档退役（Retire，移回草稿库并保留快照）」。

### 5.2 跨引擎 Harness 编译器（`harness_evolution/compiler.rs`）

将仓库静态规则与已验证规则统一编译同步到多引擎格式，消除重复维护：

- **编译原则**：采用受控标记块（`<!-- wise-harness:begin -->` … `<!-- wise-harness:end -->`），仅替换受管区块，绝不覆盖用户手写内容；首次写入与每次更新均做 SHA256 冲突检测与备份。
- **目标适配映射**：
  - `claude` → `CLAUDE.md`（规则摘要指针） + `.claude/rules/harness-learned.md`（详细条目）
  - `codex` / `deepseek` / `opencode` / `gemini` / `qoder` → `AGENTS.md` 受管区块 + 运行时 `evolvingContextExtras.ts`（动态经验 + Level-1 技能目录）
  - `cursor` → `.cursor/rules/wise-harness.mdc`（带合法 MDC frontmatter：`description`、`globs`、`alwaysApply: false`）
- **通用路径召回升级**：替换 `evolvingContextExtras.ts` 中硬编码的目录正则，改为：
  1. 提取用户消息中的任意相对路径 token 与文件名；
  2. 结合当前仓库 `git status` / `git diff --name-only` 活跃文件列表作为隐式 `touchedPaths`；
  3. 后端 `memory.rs` 按路径树公共前缀深度（而非纯精确字符串）计算路径加权分。

### 5.3 Tauri IPC 命令契约（M2）

| 命令名 | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- |
| `harness_list_skill_metrics` | `{ repositoryPath }` | `HarnessSkillMetric[]` | 获取仓库各技能的注入数、加载数、硬验证通过率与建议状态 |
| `harness_resolve_session_attribution_v2` | `{ input: ResolveAttributionV2Input }` | `AttributionResolutionSummary` | 同时结算 `experience` 与 `skill`（含 `loadedSkillIds`、`evidenceSource`、`verificationRunId`） |
| `harness_retire_installed_skill` | `{ repositoryPath, skillId }` | `HarnessSkillDraft` | 将已安装技能安全归档至草稿库并留存快照 |
| `harness_preview_compiler_sync` | `{ repositoryPath, targets? }` | `CompilerSyncPreview[]` | 预览各引擎目标文件的 Diff、冲突状态与 Token 增量 |
| `harness_apply_compiler_sync` | `{ repositoryPath, targets, forceOnConflict? }` | `CompilerSyncApplyResult` | 原子写入并备份各目标引擎规则文件 |
| `harness_rollback_compiler_sync` | `{ repositoryPath, syncBatchId }` | `u32` | 按批次一键回滚多引擎同步写入 |

### 5.4 M2 验收标准

- 非 Claude 引擎会话可完整记录技能的注入率与实际加载率，面板可直观筛选低效/失败技能并执行 Retire/Refine。
- 批准一条静态规则提案后，可一键预览并同步到 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/wise-harness.mdc`，且不破坏文件内既有手写段落。
- 在 Go/Python/Monorepo（如 `packages/`、`cmd/`、`internal/`）仓库中，经验按路径召回命中率不依赖固定目录名。

---

## 6. M3：留出集回归验证（Frozen Eval Gate）

### 6.1 目标与流程

解决自进化系统“新规则修好 A、弄坏 B”的退化问题：为仓库维护 3–10 个冻结的回归任务（`harness_eval_cases`），在安装新技能或晋升关键静态规则前，于临时 Worktree 中跑 Baseline vs Candidate 对比。

```text
选择候选变更（技能草稿 / 规则提案 / 经验集）
  → git worktree add 临时隔离目录（固定 baseCommit）
  → 依次执行 Eval Case：Baseline（不注入候选） vs Candidate（注入候选）
  → 每个 Case 执行 M1 RepoVerificationGate（command + OCR）
  → 汇总对比：通过率 Δ、Token 成本 Δ、耗时 Δ、是否出现回归（Pass → Fail）
  → 清理临时 Worktree → 写入 harness_eval_runs 并展示放行建议
```

### 6.2 数据模型（`063_harness_eval_gate.sql`）

```sql
CREATE TABLE IF NOT EXISTS harness_eval_cases (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    base_commit TEXT,                  -- 可选，空则使用当前 HEAD
    verification_check_ids_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_eval_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    target_kind TEXT NOT NULL,         -- 'skill_draft' | 'rule_proposal' | 'experience' | 'manual_suite'
    target_id TEXT,
    engine TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,              -- 'running' | 'completed' | 'failed' | 'cancelled'
    baseline_pass_rate REAL NOT NULL DEFAULT 0,
    candidate_pass_rate REAL NOT NULL DEFAULT 0,
    regressed_case_count INTEGER NOT NULL DEFAULT 0,
    improved_case_count INTEGER NOT NULL DEFAULT 0,
    avg_token_delta INTEGER NOT NULL DEFAULT 0,
    verdict TEXT NOT NULL DEFAULT 'pending', -- 'pass' | 'regressed' | 'inconclusive'
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS harness_eval_case_results (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    arm TEXT NOT NULL,                 -- 'baseline' | 'candidate'
    passed INTEGER NOT NULL DEFAULT 0,
    verification_run_id TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    diff_stat_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    created_at INTEGER NOT NULL
);
```

### 6.3 放行规则与成本护栏

- **防负优化判定**：任意用例出现 `baseline=pass && candidate=fail` 即判 `verdict = "regressed"`，在审阅面板给出红色阻断提示（允许人工强制覆盖并记入审计日志）。
- **并发与成本控制**：默认串行或最多 2 并发 Worktree；支持单用例超时（默认 5 分钟）与一键取消（沿用 `open_code_review.rs` 的 `ACTIVE` cancellation token 模式）；支持从历史真实会话一键“转为留出集用例”。

### 6.4 Tauri IPC 命令契约（M3）

| 命令名 | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- |
| `harness_upsert_eval_case` | `{ input: UpsertEvalCaseInput }` | `HarnessEvalCase` | 创建或更新回归用例（支持从历史会话导入） |
| `harness_list_eval_cases` | `{ repositoryPath }` | `HarnessEvalCase[]` | 列出仓库回归用例 |
| `harness_delete_eval_case` | `{ id }` | `bool` | 删除回归用例 |
| `harness_start_eval_run` | `{ input: StartEvalRunInput }` | `HarnessEvalRun` | 异步启动 Baseline vs Candidate 回归评测，流式推送进度事件 `wise-harness-eval-progress` |
| `harness_cancel_eval_run` | `{ evalRunId }` | `bool` | 取消运行中的评测并回收临时 Worktree |
| `harness_get_eval_run_detail` | `{ evalRunId }` | `HarnessEvalRunDetail` | 获取汇总指标与逐用例对比明细 |

### 6.5 M3 验收标准

- 支持一键把已解决的历史会话转存为 `harness_eval_cases`。
- 评测结束后临时 Worktree 与临时分支 100% 回收，不污染主工作区。
- 候选技能/规则触发回归时，评审面板明确标出退化用例及其验证输出尾部。

---

## 7. M4：多引擎 Arena 与数据驱动路由

### 7.1 目标与核心链路

复用 Worktree 隔离、M1 硬验证门闸与 `ai_usage_multi_source.rs` 的多源用量统计，把“人工盲选引擎”升级为“可量化对比 + 自动推荐”。

1. **并行竞速（Best-of-N Arena）**：用户在任务输入时勾选 2–3 个候选引擎/模型（如 `claude` vs `codex` vs `deepseek`），Wise 为每个参赛引擎拉起独立 Worktree（均注入同一份 M2 Harness 上下文），并行执行同一任务。
2. **统一客观打分**：各参赛分支完成后自动运行同一套 M1 `RepoVerificationGate`，结合 `ai_usage_multi_source.rs` 采集耗时、输入/输出 Token、估算费用与 OCR 严重问题数，产出对比卡。
3. **一键采纳与回写**：用户对比 Diff 与验证证据后选择胜出分支（`cherry-pick` / `merge` 回当前分支），并清理其余 Worktree；同时将本次「任务类型 × 引擎表现」沉淀到 `repo_engine_profiles`，供后续新建会话时展示推荐徽标。

### 7.2 数据模型（`066_harness_multi_engine_arena.sql`）

```sql
CREATE TABLE IF NOT EXISTS harness_arena_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    prompt TEXT NOT NULL,
    task_category TEXT,                -- 'bugfix' | 'feature' | 'refactor' | 'test' | 'docs'
    base_commit TEXT NOT NULL,
    status TEXT NOT NULL,              -- 'running' | 'completed' | 'cancelled'
    winner_entry_id TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS harness_arena_entries (
    id TEXT PRIMARY KEY,
    arena_run_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    session_id TEXT,
    worktree_path TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    status TEXT NOT NULL,              -- 'queued' | 'running' | 'verifying' | 'completed' | 'failed' | 'cancelled'
    verification_run_id TEXT,
    gate_passed INTEGER,
    ocr_issue_count INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL,
    diff_files_count INTEGER NOT NULL DEFAULT 0,
    diff_insertions INTEGER NOT NULL DEFAULT 0,
    diff_deletions INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS repo_engine_profiles (
    repository_path TEXT NOT NULL,
    task_category TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    sample_count INTEGER NOT NULL DEFAULT 0,
    gate_pass_count INTEGER NOT NULL DEFAULT 0,
    winner_count INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    avg_cost_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repository_path, task_category, engine, model)
);
```

### 7.3 Tauri IPC 命令契约（M4）

| 命令名 | 参数 | 返回值 | 说明 |
| --- | --- | --- | --- |
| `harness_start_arena_run` | `{ input: StartArenaRunInput }` | `HarnessArenaRun` | 创建多引擎并行 Worktree 任务，推送 `wise-harness-arena-progress` 事件 |
| `harness_cancel_arena_run` | `{ arenaRunId }` | `bool` | 终止未完成引擎并回收所有临时 Worktree |
| `harness_get_arena_run` | `{ arenaRunId }` | `HarnessArenaRunDetail` | 获取各参赛引擎的验证结果、Diff 统计与成本对比 |
| `harness_adopt_arena_winner` | `{ arenaRunId, entryId, strategy }` | `AdoptArenaResult` | 将胜出分支通过 `merge` / `cherry-pick` / `patch` 应用到目标工作区，更新 `repo_engine_profiles` 并清理其余 Worktree |
| `harness_recommend_engine` | `{ repositoryPath, taskCategory? }` | `EngineRecommendation[]` | 基于 `repo_engine_profiles` 返回按通过率与性价比排序的引擎建议 |

### 7.4 M4 验收标准

- 同一任务可并发派发 2–3 个引擎在独立 Worktree 执行，互不阻塞且均自动过 M1 验证门闸。
- 对比卡清晰呈现「验证通过 / OCR 问题数 / Diff 规模 / 耗时 / Token 与费用」，支持一键预览 Diff 与采纳胜出结果。
- 采纳后自动清理全部临时 Worktree，且 `repo_engine_profiles` 累计样本达到阈值（如 ≥3 次）后可在 Composer 引擎选择器展示推荐提示。

---

## 8. 风险、安全与测试矩阵

| 风险项 | 缓解策略 |
| --- | --- |
| 验证命令或 Eval 进程泄漏/卡死 | 复用 `verification_runner.rs` 独立进程组 + 硬超时 `SIGKILL`；应用退出钩子 `app_shutdown.rs` 统一回收未清理子进程与临时 Worktree |
| Worktree 磁盘膨胀或异常残留 | 临时 Worktree 统一归口 `<repo-parent>/wise-worktrees/harness-*`，启动时扫描并清理孤儿目录 |
| 多引擎规则同步覆盖用户手写规范 | 严格限定 `<!-- wise-harness:begin/end -->` 受管区块 + SHA256 冲突检测 + `~/.wise/harness-backups/` 原子备份回滚 |
| 硬验证耗时拖慢普通对话体验 | M1 默认 `auto_run_on_session_settled = 0`（按需手动或按仓库显式开启）；后台异步执行且不阻塞新一轮输入 |

### 测试覆盖要求

- **Rust 单测**：`verification_runner`（超时/退出码/HEAD 稳定性）、`verifier`（门闸汇总与硬归因权重）、`compiler`（受管区块幂等替换/冲突报错/回滚）、`eval_gate`（回归判定）、`arena`（Worktree 生命周期与画像聚合）。
- **前端单测**（`bun test`）：`harnessEvolutionScheduler.test.ts`（硬验证优先于软归因）、`evolvingContextExtras.test.ts`（通用路径提取 + 技能快照记录）、`harnessEvalGate.test.ts`、`harnessArena.test.ts`。
