/**
 * Claude Code 内置 `/` 命令补全目录。
 *
 * 同步基线：https://code.claude.com/docs/en/commands.md（2026-11-17 校对，
 * 覆盖 CLI v2.1.220+ 已落地项与文档标注 v2.1.2xx–v2.1.3xx 的新增项）。
 * 并行代理与工作流：https://code.claude.com/docs/zh-CN/agents
 * Subagent：https://code.claude.com/docs/zh-CN/sub-agents · Agent view：https://code.claude.com/docs/zh-CN/agent-view
 * 动态工作流：https://code.claude.com/docs/zh-CN/workflows
 *
 * 维护约定：
 * - 官方新增/移除命令时，同步改本文件与 `claudeCodeSlashCommands.test.ts` 的 `OFFICIAL_LABELS`。
 * - 官方命令一律保留；仅标记「旧版本／已移除」而不删除，避免老 CLI 用户失去补全。
 * - Wise 自有命令（/ultracode、/models、/new）在描述里标注「Wise」，与官方命令区分。
 */
export interface ClaudeBuiltinSlashCommand {
  label: string;
  description: string;
  /**
   * 官方别名（不含独立条目者）。
   * 用途：补全查询匹配、保留字去重、跨引擎「Claude 专用命令」提示。
   * 注意：有独立条目的别名（/review、/cost、/stats）不在此列出，避免一 token 两命令。
   */
  aliases?: readonly string[];
}

/** 按 label 字母序，便于 diff 与检索 */
export const CLAUDE_BUILTIN_SLASH_COMMANDS: readonly ClaudeBuiltinSlashCommand[] = [
  {
    label: "add-dir",
    description: "添加本会话可访问的工作目录（Tab 补全；已加目录中的 .claude 配置不生效）",
  },
  {
    label: "advisor",
    description: "开关 advisor 工具：在关键时刻咨询第二个模型（fable/opus/sonnet 或完整 ID；v2.1.260+）",
  },
  {
    label: "agents",
    description:
      "Wise 拦截：列出 .claude/agents 子代理配置（CLI 新版 /agents 仅打印创建/管理指引，交互 UI 已移除）",
  },
  {
    label: "artifact-capabilities",
    description: "Skill：加载 artifact 运行时能力参考（连接器调用、文件下载等；需 artifacts 可用）",
  },
  {
    label: "artifact-diagramming",
    description: "Skill：加载 artifact 图表绘制指南（明暗主题都可读的 inline SVG；v2.1.221+）",
  },
  {
    label: "artifacts",
    description: "列出我拥有或被共享的 artifacts，可附加到会话、浏览器打开或复制链接",
  },
  {
    label: "auto-mode-setup",
    description: "从项目与近期会话起草 autoMode.environment 条目，审阅后写入用户设置（v2.1.228+）",
  },
  {
    label: "autocompact",
    description: "设置自动压缩窗口：/autocompact 500k 或 auto；无参数查看当前值（v2.1.221+）",
  },
  {
    label: "autofix-pr",
    description: "监视当前分支 PR，CI 失败或评审意见时自动推送修复（需 gh 与云会话）",
  },
  {
    label: "background",
    description: "将会话转为后台代理并释放终端；用 claude agents 监控",
    aliases: ["bg"],
  },
  {
    label: "batch",
    description: "Skill：大规模改动拆为 5–30 个单元，各 worktree 并行子 Agent 并分别开 PR",
  },
  {
    label: "branch",
    description: "从当前对话分叉分支会话，可 /resume 回到原会话；独立后台副本用 /fork",
  },
  { label: "btw", description: "旁路提问，不写入主对话历史" },
  {
    label: "bug",
    description: "报告 bug 或分享会话；在同意页选择附带多少历史（与 /feedback 同一对话框）",
    aliases: ["share"],
  },
  {
    label: "cd",
    description: "把本会话切换到新的工作目录并保留对话（与 /add-dir 追加目录不同）",
  },
  { label: "chrome", description: "配置 Claude in Chrome 设置" },
  {
    label: "claude-api",
    description:
      "Skill：加载 Claude API / Managed Agents 参考（migrate/upgrade/api-version/prompt-audit 等子命令）",
  },
  {
    label: "claude-in-chrome",
    description: "Skill：让 Claude 经 Chrome 扩展在浏览器执行任务（需启用 Chrome 集成）",
  },
  {
    label: "clear",
    description: "清空当前会话的历史与上下文（官方亦别名 /new；Wise 的 /new 指向新建标签）",
    aliases: ["reset"],
  },
  {
    label: "code-review",
    description:
      "Skill：审查 diff/PR/分支的正确性 bug 与简化机会（--fix/--comment；ultra 云端深审，v2.1.154+）",
  },
  {
    label: "color",
    description: "设置提示栏颜色 red/blue/green/yellow/purple/orange/pink/cyan，default 重置",
  },
  { label: "compact", description: "压缩对话历史释放上下文，可附带聚焦说明" },
  {
    label: "config",
    description: "打开设置（主题、模型、输出风格等）；支持 /config key=value 直接写入",
    aliases: ["settings"],
  },
  {
    label: "context",
    description: "可视化上下文占用与优化建议（/context all 展开明细；Wise 侧给出本地估算）",
  },
  {
    label: "copy",
    description: "复制最近一条助手回复到剪贴板（/copy N 指定第 N 条；选择器中 w 写入文件）",
  },
  { label: "cost", description: "会话费用与额度（/usage 别名）" },
  {
    label: "dataviz",
    description: "Skill：图表/仪表板设计指导（图表选型、配色可访问性校验、标注与交互规则）",
  },
  { label: "debug", description: "开启调试日志并排查当前会话（Skill）" },
  {
    label: "deep-research",
    description: "Workflow：多路 Web 搜索、交叉验证来源并合成带引用报告",
  },
  {
    label: "design",
    description: "Skill：在画布上起草 UI 稿/流程/落地页并发布为 Claude Design artifact（v2.1.265+）",
  },
  {
    label: "design-consent",
    description: "授予 Claude 访问 Claude Design 项目的能力（应答 Claude 的提示时由使用者本人执行）",
  },
  {
    label: "design-login",
    description: "用 claude.ai 账户授权 /design-sync 的设计系统访问",
  },
  {
    label: "design-revoke",
    description: "撤回 Claude 对 Claude Design 项目的访问权限",
  },
  {
    label: "design-sync",
    description: "Skill：把仓库 React 设计系统转换并上传到 Claude Design（首次同步逐组件校验，较慢）",
  },
  {
    label: "desktop",
    description: "在 Desktop 应用继续当前会话（需 macOS 或 x64 Windows 及 Claude 订阅）",
    aliases: ["app"],
  },
  { label: "diff", description: "审查工作树未提交改动与各轮 diff" },
  {
    label: "doctor",
    description: "诊断安装/设置/扩展/CLAUDE.md，确认后由 Claude 应用修复（支持 prompt-audit）",
    aliases: ["checkup"],
  },
  {
    label: "effort",
    description:
      "设置推理力度 low…xhigh/max/auto 或 status；ultracode on|off 为会话级开关（Wise 另有 /ultracode 拦截）",
  },
  {
    label: "exit",
    description: "退出 CLI；附着后台会话时仅分离而会话继续运行",
    aliases: ["quit"],
  },
  { label: "export", description: "导出当前对话为纯文本，带文件名则直接写入该文件" },
  { label: "fast", description: "开关 fast mode" },
  {
    label: "feedback",
    description: "提交产品反馈（与 /bug 同一对话框；支持审阅 Claude 起草的反馈草稿）",
  },
  {
    label: "fewer-permission-prompts",
    description: "Skill：扫描 transcript 生成只读工具 allowlist，写入项目 settings 以减少权限提示",
  },
  {
    label: "focus",
    description: "切换焦点视图：仅最近提示、工具摘要与最终回复（仅全屏渲染可用）",
  },
  {
    label: "fork",
    description: "把当前对话复制到新的后台会话并继续在此工作；支线子代理用 /subtask",
  },
  {
    label: "goal",
    description: "设置完成条件，每回合后评估直至满足或 /goal clear（需 v2.1.139+）",
  },
  {
    label: "heapdump",
    description: "导出 JS 堆快照到 ~/Desktop 排查内存（默认隐藏，需输入全名；含敏感内容勿外发）",
  },
  { label: "help", description: "显示帮助与可用命令" },
  { label: "hooks", description: "查看与管理 Hook 配置（Wise 拦截：本会话输出配置摘要）" },
  { label: "ide", description: "管理 IDE 集成与状态" },
  {
    label: "import",
    description: "从 Codex / Gemini CLI / Cursor 导入指令、MCP、命令、子代理与技能（--dry-run/--yes）",
  },
  {
    label: "init",
    description: "生成项目 CLAUDE.md 入门指南（CLAUDE_CODE_NEW_INIT=1 进入交互式初始化）",
  },
  { label: "insights", description: "生成 HTML 报告分析近期会话模式与摩擦点（云会话不可用）" },
  {
    label: "install-github-app",
    description: "为仓库配置 Claude GitHub Actions 与密钥（仅 github.com）",
  },
  { label: "install-slack-app", description: "安装 Claude Slack 应用（浏览器完成 OAuth）" },
  { label: "keybindings", description: "编辑快捷键配置文件" },
  {
    label: "list-agents",
    description: "列出可消息的子代理、团队队友与其他会话（需启用跨会话消息）",
    aliases: ["peers"],
  },
  { label: "login", description: "登录 Anthropic 账号" },
  { label: "logout", description: "登出 Anthropic 账号" },
  {
    label: "loop",
    description: "Skill：按间隔重复执行提示（/loop 5m check deploy）；见定时任务文档",
    aliases: ["proactive"],
  },
  {
    label: "mcp",
    description: "管理 MCP 连接与 OAuth（reconnect/enable/disable <server|all>；Wise 拦截为本地状态表）",
  },
  { label: "memory", description: "编辑 CLAUDE.md、开关自动记忆并查看记忆条目" },
  {
    label: "mobile",
    description: "显示移动端下载二维码",
    aliases: ["ios", "android"],
  },
  {
    label: "model",
    description: "切换当前会话模型与 effort；无参数打开选择器（Wise：打开模型切换面板）",
  },
  {
    label: "models",
    description: "Wise 扩展：打开模型切换面板，快速切换当前会话模型（等同 /model 选择器）",
  },
  {
    label: "new",
    description: "Wise 本地：新建空白会话标签（官方 /clear 亦别名 /new，语义一致）",
  },
  {
    label: "output-style",
    description: "列出或切换输出样式，如 /output-style concise（v2.1.269+）",
  },
  { label: "passes", description: "分享 Claude Code 免费一周给好友（需账户资格）" },
  {
    label: "permissions",
    description: "管理工具 allow/ask/deny 规则、工作目录与 auto 模式分类器规则",
    aliases: ["allowed-tools"],
  },
  { label: "plan", description: "进入规划模式，可附带任务描述" },
  {
    label: "plugin",
    description: "管理插件：list/install/enable/disable 与 marketplace add/update（Wise 本地执行）",
  },
  {
    label: "plugin-authoring",
    description: "Skill：加载编写 Claude mod 的参考（内置插件技能，可在 /plugin 中关闭；v2.1.287+）",
  },
  { label: "powerup", description: "通过交互式课程了解 Claude Code 功能" },
  {
    label: "privacy-settings",
    description: "查看与更新隐私设置（Pro/Max/Ultra 计划）",
  },
  { label: "radio", description: "打开 Claude FM lo-fi 电台（无浏览器时打印流地址）" },
  {
    label: "rate-limit-options",
    description: "触达用量上限时的继续方式：等待重置自动继续 / 加额度 / 升级计划",
  },
  { label: "recap", description: "按需生成当前会话一行摘要" },
  { label: "release-notes", description: "交互式查看版本更新说明" },
  {
    label: "reload-plugins",
    description: "热重载已启用插件（--force 跳过「MCP 工具变更会使提示缓存失效」的告警）",
  },
  {
    label: "reload-skills",
    description: "重新扫描 Skill/命令目录，热加载磁盘新增或变更（v2.1.152+）",
  },
  {
    label: "remote-control",
    description: "允许从 claude.ai 远程控制本会话（需 claude.ai 订阅）",
    aliases: ["rc"],
  },
  { label: "remote-env", description: "配置 --remote 启动的云会话默认云环境" },
  { label: "rename", description: "重命名当前会话；无参数则从对话历史自动生成" },
  {
    label: "restart",
    description: "重启并恢复本会话以应用已安装更新（v2.1.288+，原生安装，非 WSL）",
    aliases: ["update"],
  },
  { label: "resume", description: "恢复指定会话或打开选择器（后台会话在选择器标 bg）", aliases: ["continue"] },
  {
    label: "review",
    description: "审查 PR 改动（/code-review 别名语义；Wise 侧拦截并指引 Git 面板）",
  },
  {
    label: "rewind",
    description: "回退对话/代码检查点或从某条消息开始摘要",
    aliases: ["checkpoint", "undo"],
  },
  { label: "run", description: "Skill：启动并驱动应用，验证改动真的生效（v2.1.145+）" },
  {
    label: "run-skill-generator",
    description: "Skill：生成项目级 /run /verify 技能，教会它们从干净环境构建并驱动应用",
  },
  { label: "sandbox", description: "切换沙箱模式（仅支持的平台可用）" },
  {
    label: "schedule",
    description: "以对话方式创建/更新/列出/运行云计划任务，原 routines",
    aliases: ["routines"],
  },
  {
    label: "scroll-speed",
    description: "调节全屏模式滚轮速度（仅全屏渲染，JetBrains 终端不可用）",
  },
  {
    label: "security-review",
    description: "审查当前分支相对 origin 默认分支的待提交改动安全风险（需 origin remote）",
  },
  {
    label: "setup-bedrock",
    description: "配置 Amazon Bedrock 认证、区域与模型固定（默认隐藏，需 CLAUDE_CODE_USE_BEDROCK=1）",
  },
  {
    label: "setup-vertex",
    description:
      "配置 Google Cloud Agent Platform 认证、项目与区域（默认隐藏，需 CLAUDE_CODE_USE_VERTEX=1）",
  },
  {
    label: "simplify",
    description: "Skill：四路并行审查改动并清理复用/简化/效率问题（查 bug 用 /code-review）",
  },
  {
    label: "skill-doctor",
    description: "查看每个 Skill 的上下文占用与使用频率，找出可关闭项（v2.1.252+）",
  },
  {
    label: "skills",
    description: "列出 Skills，可按名称/来源过滤，按 t 以 token 排序并切换可见性",
  },
  {
    label: "slides",
    description: "Skill：按 brief 生成 Claude Slides artifact 演示文稿（v2.1.265+，需 artifacts）",
  },
  { label: "stats", description: "打开用量统计页（/usage 别名）" },
  {
    label: "status",
    description: "打开设置中的状态页（版本、模型、账户、连接；Wise 拦截为会话状态摘要）",
  },
  { label: "statusline", description: "配置终端状态行（无参数从 shell 提示符自动配置）" },
  { label: "stickers", description: "订购 Claude Code 贴纸" },
  {
    label: "stop",
    description: "停止已附加的后台会话（transcript 与 worktree 均保留；仅分离用 /exit）",
  },
  {
    label: "subtask",
    description: "派发继承完整对话的子代理，结果回到本对话（agent 视图关闭时不可用）",
  },
  {
    label: "tasks",
    description: "列出与管理当前会话后台任务（子代理/bash 等，含已完成子代理）",
    aliases: ["bashes"],
  },
  { label: "team-onboarding", description: "依据近 30 天用法生成团队上手指南" },
  { label: "teleport", description: "从 Web 会话拉取分支与对话到当前终端（需订阅）", aliases: ["tp"] },
  {
    label: "terminal-setup",
    description: "配置终端 Shift+Enter 换行等快捷键（VS Code/Cursor/Alacritty/Zed/iTerm2）",
  },
  { label: "theme", description: "切换配色主题（auto/明暗变体/色盲可访问/自定义）" },
  { label: "tui", description: "切换 default/fullscreen 渲染并保留对话；无参数打印当前渲染器" },
  {
    label: "ultracode",
    description:
      "Wise 拦截：切换本会话的 OMC ultracode 模式（per-session override；/ultracode off 关闭；/ultracode <prompt> 启用并直接发送）",
  },
  {
    label: "ultraplan",
    description: "旧版：在 ultraplan 云端起草计划后回传执行（官方已移除，改用 /plan）",
  },
  { label: "ultrareview", description: "云端多 Agent 深度代码审查（等价 /code-review ultra）" },
  {
    label: "update-config",
    description:
      "Skill：描述设置变更（允许某命令、设环境变量、加 Hook），由 Claude 编辑对应 settings.json；主题/模型用 /config",
  },
  { label: "upgrade", description: "打开升级订阅页面" },
  {
    label: "usage",
    description: "会话费用、计划额度与活动统计（/cost /stats 别名）",
  },
  {
    label: "usage-credits",
    description: "配置超额用量积分，或向管理员申请（原 /extra-usage）",
  },
  { label: "verify", description: "Skill：构建并运行应用做行为验证（v2.1.145+）" },
  { label: "voice", description: "开关语音听写 hold/tap/off（需 Claude.ai 账户）" },
  { label: "web-setup", description: "用本地 gh CLI 凭据为云会话连接 GitHub" },
  {
    label: "workflow-authoring",
    description: "Skill：加载动态工作流脚本编写参考（脚本 API、恢复行为、质量模式；v2.1.248+）",
  },
  {
    label: "workflows",
    description: "打开动态工作流进度视图：观看/暂停/恢复/保存运行中与已完成工作流（v2.1.154+）",
  },
] as const;

/** 展开别名后的全部可识别 token（含 label 本身），用于补全匹配与保留字判断。 */
export function claudeSlashCommandTokens(): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const cmd of CLAUDE_BUILTIN_SLASH_COMMANDS) {
    tokens.add(cmd.label.trim().toLowerCase());
    for (const alias of cmd.aliases ?? []) {
      tokens.add(alias.trim().toLowerCase());
    }
  }
  return tokens;
}

/** 按 label 或别名解析命令；未命中返回 null。 */
export function findClaudeBuiltinCommand(
  token: string,
): ClaudeBuiltinSlashCommand | null {
  const key = token.trim().toLowerCase();
  if (!key) return null;
  for (const cmd of CLAUDE_BUILTIN_SLASH_COMMANDS) {
    if (cmd.label.toLowerCase() === key) return cmd;
    if (cmd.aliases?.some((alias) => alias.toLowerCase() === key)) return cmd;
  }
  return null;
}
