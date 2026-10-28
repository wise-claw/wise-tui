import type { SessionExecutionEngine } from "../types";
import { listBuiltinSlashCommandsForEngine } from "../constants/engineSlashCommands";
import { splitLeadingAtMentionPrefix } from "./composerDefaultInstruction";
import { parseComposerLocalSlashCommand } from "./composerLocalSlashCommand";
import { SESSION_DISPLAY_LANGUAGE_PROMPT_PREFIX } from "./sessionDisplayLanguagePrompt";

/** 由执行引擎根据需求、上下文和实际改动决策，不用关键词替代模型判断。 */
export const PAGE_DEVELOPMENT_VERIFICATION_PROMPT = `<wise-page-development-verification>
Wise 页面开发与回归规则（补充执行上下文，遵循用户的明确范围与工具权限）：
- 自主判断：结合本轮需求、会话上下文、仓库启动方式和实际 diff 判断是否需要浏览器回归；实现过程中范围改变时重新判断。页面新增或修改、布局/样式/响应式、路由、表单、交互状态、前后端页面联动，以及页面缺陷修复，通常需要真实浏览器验证，不必等待用户要求“打开浏览器”。纯文档、纯后端、纯分析或不改变页面可观察行为的重构，可用针对性测试验证并跳过浏览器；用户明确要求不启动浏览器时遵从。
- 需要回归时直接执行：先从项目文档、脚本与运行日志确定启动命令和真实地址，复用可用的本地服务，否则启动项目并确认就绪；不要猜测端口、路由或成功状态。仅当缺少必要地址、登录或运行条件且无法从项目推断时请求补充。
- 浏览器入口：优先阅读已安装的 wise-browse/SKILL.md，并使用 wise browse help 确认命令。用 wise browse open <实际地址> 进入页面，首个页面命令会按现有配置自动启动或复用浏览器，无需用户手动打开。共享浏览器先读取 wise browse tab list，页面命令绑定 --tab <pageId>。CLI 缺失时先完成可运行的检查，再说明在会话工具菜单“浏览器设置 → 一键安装”补齐；不要反复执行失败命令。
- 按改动验证：先列出简短验收点，覆盖受影响页面、主要操作路径和相关失败/空/加载状态；布局或响应式改动检查相关视口。读取 snapshot 定位真实元素，执行点击、输入、跳转等交互并断言结果；涉及视觉效果时截图并实际查看。需要时检查控制台与网络错误，不能只凭构建成功或页面能打开就宣称效果正确。
- 验证闭环：优先使用确定性 assert；多步回归可用 wise browse accept --file <验收文件> 并读取 wise browse report，保留截图和验收报告作为可检查产物。发现问题先修复，再对受影响流程复测；passed: false、命令失败或未查看的截图均不能当作通过。
- 交付证据：页面开发完成时说明是否进行了浏览器回归、判断依据、实际验证的地址/流程、结果及截图或报告路径；跳过或受阻时说明原因、已完成的替代检查和剩余未验证项。不得把模拟数据、未执行的步骤或环境不可用写成“回归通过”。
</wise-page-development-verification>`;

/** 仅在发送给引擎时追加，不改变输入框、用户消息或原生控制命令。 */
export function applyPageDevelopmentVerificationToPrompt(
  prompt: string,
  engine: SessionExecutionEngine,
): string {
  if (!prompt.trim() || prompt.endsWith(PAGE_DEVELOPMENT_VERIFICATION_PROMPT)) return prompt;

  // 非 Claude 引擎可能已经添加回复语言前缀；只按原始正文判断命令语义。
  const languageEnd = prompt.startsWith(SESSION_DISPLAY_LANGUAGE_PROMPT_PREFIX) ? prompt.indexOf("\n\n") : -1;
  const routingText = languageEnd >= 0 ? prompt.slice(languageEnd + 2) : prompt;
  const { body } = splitLeadingAtMentionPrefix(routingText.trim());
  const slash = body.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/u);
  if (slash) {
    // 控制命令的参数不是开发需求；带任务的自定义技能/默认指令仍获得回归规则。
    const command = slash[1]!.toLowerCase();
    const local = parseComposerLocalSlashCommand(`/${command}`);
    const builtin = listBuiltinSlashCommandsForEngine(engine).some((item) => item.label.toLowerCase() === command);
    if (!slash[2]?.trim() || (local && local.kind !== "ultracode") || builtin) return prompt;
  }

  return `${prompt}\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`;
}
