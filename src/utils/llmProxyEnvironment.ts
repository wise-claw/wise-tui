import { SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../constants/sessionExecutionEngine";

/** Codex 的两种传输方式共享同一套 Provider 与代理配置。 */
export function llmProxyEnvironmentKey(engine: SessionExecutionEngine): SessionExecutionEngine {
  return engine === "codex-rpc" ? "codex" : engine;
}

export function supportsLlmProxy(engine: SessionExecutionEngine): boolean {
  return engine === "claude" || engine === "codex" || engine === "codex-rpc";
}

export function llmProxyEnvironmentHint(engine: SessionExecutionEngine): string {
  if (engine === "claude") {
    return "新建 Claude Code 会话后生效；切换模型档案会同步上游（本地 FCC/OpenCode 地址除外）。";
  }
  if (llmProxyEnvironmentKey(engine) === "codex") {
    return "下一回合启动 Codex 时生效；上游默认读取当前 Provider 配置，沿用原有认证。OpenCode 桥接运行时优先使用桥接。";
  }
  return `${SESSION_EXECUTION_ENGINE_LABELS[engine].title} 暂未接入 LLM 流量代理，请在该执行环境的模型或 Provider 设置中配置连接。`;
}
