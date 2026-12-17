import type { ClaudeSession } from "../../types";
import { assistantMessagePostToolTextParts } from "../../utils/assistantOrphanMarkdown";
import {
  indexOfLastRenderableUserMessage,
  isAssistantDisplayNoiseText,
  isDisplayNoiseUserMessageText,
  userMessagePlainTextForDisplay,
} from "../../utils/claudeChatMessageDisplay";
import { sessionHadRecentClaudeTurnFailureNotice } from "../../utils/claudeSessionTurnFailure";

function replyLines(text: string): string[] {
  let fence = "";
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence)) fence = "";
      continue;
    }
    const marker = line.match(/^(`{3,}|~{3,})/);
    if (marker) {
      fence = marker[1]!;
      continue;
    }
    if (!line || line.startsWith(">")) continue;
    lines.push(line
      .replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)、]\s*)/, "")
      .replace(/\*\*|`/g, "")
      .replace(/\[([^\]\[]+)\]\([^)]+\)/g, "$1")
      .trim());
  }
  return lines;
}

function explicitNextStep(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const match = line.match(/(?:^|[。！]\s*)(?:💡|下一步(?:行动|建议|操作)?|后续建议|建议接下来|next steps?\b|follow-up\b|suggestion\b)\s*[：:]?\s*(.*)$/i)
      ?? line.match(/(?:^|[。！]\s*)(?:如果你(?:需要|愿意|希望)[，,]\s*)?我可以(?:继续|帮你|直接)?\s*(.+)$/);
    if (!match) continue;
    const action = (match[1] || lines[i + 1] || "")
      .replace(/^(?:建议|可以|我可以|你可以|可继续|是)\s*[：:]?\s*/, "")
      .replace(/^(?:帮你|直接)\s*/, "")
      .trim();
    // 只接受短句。避免把示例命令、HTML、隐形控制符或派发指令写入编辑器。
    if (action.length < 4 || action.length > 120) continue;
    if (/^(?:无需|不需要|没有|暂无|已完成|提示词|功能)/.test(action)) continue;
    if (/[<>@＠\u200b-\u200f\u202a-\u202e\u2066-\u2069]|^[/!$#]|[？?：:]$/.test(action)) continue;
    return action;
  }
  return null;
}

/** 只在有明确后续动作时给出建议，闲聊或信息不足时保留原占位符。 */
function inferNextStep(reply: string): string | null {
  if (/(?:测试|构建|编译)(?:仍然|仍|未)?失败|测试未通过|\b[1-9]\d* (?:tests? )?failed\b/i.test(reply)) {
    return "定位失败原因，修复后重新运行检查并报告结果。";
  }
  if (/(?:尚未|还没|未能|没有|未)(?:运行|执行|跑|做)?[^。，\n]{0,12}(?:测试|验证|回归)/.test(reply)) {
    return "运行本次改动相关的测试，检查并修复失败项。";
  }
  const app = reply.match(/(?:^|[\s/：:])([\w\u4e00-\u9fff.-]{1,48})\.app\b/i)?.[1];
  if (app && /(?:构建|打包)(?:成功|完成|通过)|已(?:生成|打包|构建)/.test(reply) && !/已(?:启动|重启)/.test(reply)) {
    if (/(?:未|还没|没有)(?:覆盖|替换|安装)/.test(reply) && /\/Applications\b|应用程序目录/.test(reply)) {
      return `将新版覆盖安装到现有应用目录，并重新启动 ${app}。`;
    }
    return `启动新版 ${app}，验证这次改动是否生效。`;
  }
  if (/测试(?:全部|均|已)?通过|\b\d+ (?:tests? )?passed\b/i.test(reply)) {
    return "审查本次改动，检查是否还有未覆盖的边界情况。";
  }
  if (/实施计划|实现方案|执行计划|实施方案/.test(reply) && !/已实现|已执行/.test(reply)) {
    return "按这个方案完成第一步，并验证结果。";
  }
  if (/(?:已|已经)(?:完成|实现|修复|修改|更新|新增|调整|添加|改好)|改动如下/.test(reply)) {
    return "对照原始需求逐项验收本次改动，列出遗漏和验证结果。";
  }
  return null;
}

export function composerNextPrompt(session: Pick<ClaudeSession, "id" | "status" | "messages" | "turnTiming">) {
  const { status, messages, turnTiming } = session;
  if (status !== "completed" && !(status === "idle" && turnTiming?.completedAt)) return null;
  const userIndex = indexOfLastRenderableUserMessage(messages);
  if (userIndex < 0 || sessionHadRecentClaudeTurnFailureNotice(messages)) return null;
  const user = messages[userIndex]!;
  const request = userMessagePlainTextForDisplay(user).trim();
  if (isDisplayNoiseUserMessageText(request)) return null;

  // 不跨轮回溯，也不从工具输出、思考过程、代码块和引用示例中提取指令。
  for (let i = messages.length - 1; i > userIndex; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    const text = message.parts.length ? assistantMessagePostToolTextParts(message.parts) : message.content;
    const lines = replyLines(text);
    const reply = lines.join("\n");
    if (!reply || isAssistantDisplayNoiseText(reply) || /(?:无需|不需要)(?:再|任何)?后续操作/.test(reply)) return null;
    const prompt = explicitNextStep(lines) ?? inferNextStep(reply);
    if (!prompt || prompt === request) return null;
    return { key: `${session.id}:${turnTiming?.startedAt ?? user.timestamp}:${user.id}`, prompt };
  }
  return null;
}
