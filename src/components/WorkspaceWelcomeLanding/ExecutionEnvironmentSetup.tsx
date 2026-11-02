import { Alert, Button, Select, Tag } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { installBuiltinAgent, refreshAgents } from "../../services/agentRegistry";
import { loadDefaultExecutionEngineFromStore, saveDefaultExecutionEngineToStore } from "../../services/wiseDefaultConfigStore";
import { normalizeSessionExecutionEngine, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { DetectedAgent } from "../../types/detectedAgent";
import { isBuiltinInstallableAgent } from "../ClaudeConfigDirPanel/agentRegistryPresentation";
import { CursorSdkConfigModal } from "../ClaudeConfigDirPanel/CursorSdkConfigModal";

export function availableWelcomeEngines(agents: DetectedAgent[]) {
  return agents.filter((agent) => agent.available && agent.kind !== "custom");
}

export function ExecutionEnvironmentSetup({ onReadyChange }: { onReadyChange: (ready: boolean) => void }) {
  const [agents, setAgents] = useState<DetectedAgent[]>([]);
  const [selected, setSelected] = useState<SessionExecutionEngine | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [cursorOpen, setCursorOpen] = useState(false);
  const alive = useRef(true);
  const available = availableWelcomeEngines(agents);

  const scan = useCallback(async () => {
    setBusy(true);
    setError("");
    onReadyChange(false);
    try {
      const [detected, saved] = await Promise.all([refreshAgents(true), loadDefaultExecutionEngineFromStore()]);
      const installed = availableWelcomeEngines(detected);
      const preferred = installed.find(agent => normalizeSessionExecutionEngine(agent.kind) === saved) ?? installed[0];
      const engine = preferred ? normalizeSessionExecutionEngine(preferred.kind) : null;
      if (engine) await saveDefaultExecutionEngineToStore(engine);
      if (!alive.current) return;
      setAgents(detected);
      setSelected(engine);
      onReadyChange(engine !== null);
    } catch (cause) {
      if (alive.current) setError(String(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [onReadyChange]);

  useEffect(() => {
    alive.current = true;
    void scan();
    return () => { alive.current = false; };
  }, [scan]);

  const install = async (agent: DetectedAgent) => {
    if (!isBuiltinInstallableAgent(agent)) return;
    setBusy(true);
    onReadyChange(false);
    setError("");
    try {
      await installBuiltinAgent(agent.kind);
      await scan();
    } catch (cause) {
      if (alive.current) {
        setError(`安装失败：${String(cause)}`);
        setBusy(false);
        onReadyChange(selected !== null);
      }
    }
  };

  const select = async (engine: SessionExecutionEngine) => {
    setBusy(true);
    setError("");
    onReadyChange(false);
    try {
      await saveDefaultExecutionEngineToStore(engine);
      if (alive.current) { setSelected(engine); onReadyChange(true); }
    } catch (cause) {
      if (alive.current) setError(`保存失败：${String(cause)}`);
    } finally { if (alive.current) setBusy(false); }
  };

  return <section className="app-welcome-runtime" aria-label="执行环境准备" aria-busy={busy}>
    <div className="app-welcome-runtime__heading">
      <div><h2>先准备执行环境</h2><p>{busy ? "正在检测或配置本机执行环境…" : available.length ? "选择默认执行环境，然后打开仓库开始工作。" : "尚未检测到可用执行环境，请先安装至少一个环境，再添加仓库。"}</p></div>
      <Button size="small" onClick={() => void scan()} disabled={busy}>重新检测</Button>
    </div>
    {error && <Alert type="error" showIcon message="执行环境准备未完成" description={error} />}
    <div className="app-welcome-runtime__engines">
      {agents.filter(agent => agent.kind !== "custom").map(agent => <div className="app-welcome-runtime__engine" key={agent.id}>
        <span>{agent.name}</span>
        {agent.available ? <Tag color="success">已就绪</Tag> : isBuiltinInstallableAgent(agent) ? <Button size="small" disabled={busy} onClick={() => void install(agent)}>安装</Button> : <Button size="small" disabled={busy} onClick={() => setCursorOpen(true)}>配置</Button>}
      </div>)}
    </div>
    {available.length > 0 && <label className="app-welcome-runtime__default">默认执行环境<Select size="small" aria-label="默认执行环境" value={selected} disabled={busy} onChange={engine => void select(engine)} options={available.map(agent => ({ value: normalizeSessionExecutionEngine(agent.kind), label: agent.name }))} /></label>}
    {cursorOpen && <CursorSdkConfigModal open onClose={() => { setCursorOpen(false); void scan(); }} onSaved={scan} />}
  </section>;
}
