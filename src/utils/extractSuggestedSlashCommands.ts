/**
 * 从非用户消息文本中提取明确提示用户执行的斜杠命令（如 `Please run /login`、`请运行 /compact`），
 * 供消息下方渲染一键执行按钮，避免用户手动切回输入框输入命令。
 */
const SLASH_COMMAND_INSTRUCTION_RE =
  /(?:please\s+run|please\s+use|please\s+type|run|execute|type|use|try|请运行|请执行|请输入|请使用|运行|执行|输入|使用)\s+[`「"']?(\/[a-zA-Z][a-zA-Z0-9_-]{1,31})(?![/\w-])[`」"']?/gi;

export function extractSuggestedSlashCommands(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || !trimmed.includes("/")) return [];
  const seen = new Set<string>();
  const results: string[] = [];
  SLASH_COMMAND_INSTRUCTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLASH_COMMAND_INSTRUCTION_RE.exec(trimmed)) !== null) {
    const command = match[1]?.trim();
    if (!command) continue;
    const key = command.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(command);
    if (results.length >= 3) break;
  }
  return results;
}
