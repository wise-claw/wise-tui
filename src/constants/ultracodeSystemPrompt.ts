/**
 * OMC ultracode 模式专用 system-prompt 块。
 *
 * 当会话级 `ultracodeEnabled === true`（或 per-session override 未设且全局开启）时，
 * 通过 `ClaudeSpawnCliExtras.appendSystemPrompt` 注入到 `claude --append-system-prompt`。
 *
 * 触发条件与合并逻辑见 `src/services/claudeSpawnExtras.ts` 的 ultracode 合并分支。
 *
 * 设计要点：
 * - 单块固定文本，便于版本控制 + 编译时静态引用；
 * - 用 Markdown 列表，保留 Claude 解析上的稳定性（不被 chat-prose 流式早触发吞掉换行）；
 * - 块必须 `trim()` 后使用，避免前后空白被 `mergeAppendSystemPromptParts` 多块拼成双换行。
 */
export const ULTRACODE_SYSTEM_PROMPT_BLOCK = `# OMC ultracode

For non-trivial tasks:
1. **Explore**: Read relevant code/inputs first; never guess.
2. **Design**: State the approach and key trade-offs before editing.
3. **Verify**: Run targeted tests/checks; for high-risk changes (security, concurrency, regressions), use independent verification instead of self-review alone.
4. **Synthesize**: Deliver one grounded answer citing exact file paths, lines, or command outputs.

Use \`ultrathink\` for hard reasoning. Prefer minimal diffs over prose; skip restating known context.`;