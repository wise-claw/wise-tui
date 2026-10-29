import { Button, message } from "antd";
import { useEffect, useSyncExternalStore } from "react";
import { SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { checkRuntimeVersion, getRuntimeVersion, runtimeAgentKind, subscribeRuntimeVersion, updateRuntimeEnvironment } from "../../services/runtimeEnvironmentUpdate";
import "./RuntimeEnvironmentVersion.css";

export function RuntimeEnvironmentVersion({ engine, active }: { engine: SessionExecutionEngine; active: boolean }) {
  const state = useSyncExternalStore(subscribeRuntimeVersion, () => getRuntimeVersion(engine), () => getRuntimeVersion(engine));
  useEffect(() => {
    if (active) void checkRuntimeVersion(engine).catch(() => {});
  }, [active, engine]);
  const { info, status, error } = state;
  const updating = status === "updating";
  const checking = status === "checking";
  const canUpdate = !!info?.upgradable && !info.manual && runtimeAgentKind(engine) !== "cursor";
  const label = SESSION_EXECUTION_ENGINE_LABELS[engine].title;

  const update = () => {
    const key = `runtime-update-${runtimeAgentKind(engine)}`;
    message.loading({ key, content: `${label} 正在后台更新…`, duration: 0 });
    void updateRuntimeEnvironment(engine).then(() => {
      message.success({ key, content: `${label} 更新完成` });
    }).catch(cause => {
      message.error({ key, content: `${label} 更新失败：${cause instanceof Error ? cause.message : String(cause)}` });
    });
  };

  return (
    <div className="app-runtime-version" aria-label="当前执行环境版本" onClick={event => event.stopPropagation()}>
      <div className="app-runtime-version__info" role="status" aria-live="polite">
        <span className="app-runtime-version__name">{label}</span>
        <span className="app-runtime-version__detail" title={error ?? info?.installed}>
          {updating ? "正在后台更新…" : checking ? "正在检查版本…" : error ? "检查或更新失败，请重试"
            : info?.manual ? `${info.installed ?? "版本未知"} · 需手动更新`
              : !info?.installed ? "未探测到本机版本"
                : !info.latest ? `${info.installed} · 暂时无法获取最新版本`
                  : canUpdate ? `${info.installed} → ${info.latest}` : `${info.installed} · 已是最新`}
        </span>
      </div>
      <div className="app-runtime-version__actions">
        <Button size="small" type="text" loading={checking} disabled={updating}
          onClick={() => void checkRuntimeVersion(engine, true).catch(() => {})}>刷新检测</Button>
        {canUpdate || updating ? (
          <Button size="small" type="primary" ghost loading={updating} disabled={checking}
            onClick={update}>自动更新</Button>
        ) : null}
      </div>
    </div>
  );
}
