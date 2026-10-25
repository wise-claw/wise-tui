import { Alert, App, Button } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  getComputerUseMcpRegistration,
  ensureCuaDriverComputerUseMcp,
  checkCuaDriverPermissions,
  getCuaDriverStatus,
  installCuaDriver,
  macosOpenPrivacyPane,
  updateCuaDriver,
  testCuaDriverConnection,
  type CuaDriverStatus,
  type CuaPermissionStatus,
  type ComputerUseMcpRegistrationState,
} from "../../services/cuaDriver";
import { getClaudeMcpStatus } from "../../services/claude";
import "../shared/AutomationSettings.css";
import "./index.css";

interface Props {
  repositoryPath?: string | null;
  onClose?: () => void;
  /** 为 false 时不拉取 cua-driver 状态（例如父级未展示）。 */
  active?: boolean;
  /** 安装或注册成功后调用，用于刷新 MCP 列表。 */
  onRefreshMcpList: () => void | Promise<void>;
}

export function ComputerUseMcpSection({ repositoryPath, active = true, onRefreshMcpList, onClose }: Props) {
  const { message, modal } = App.useApp();
  const [cuaDriverBusy, setCuaDriverBusy] = useState(false);
  const [cuaDriverStatusLoading, setCuaDriverStatusLoading] = useState(false);
  const [cuaDriverStatus, setCuaDriverStatus] = useState<CuaDriverStatus | null>(null);
  const [driverError, setDriverError] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<CuaPermissionStatus | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [registration, setRegistration] = useState<ComputerUseMcpRegistrationState | null>(null);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [connection, setConnection] = useState<{ ok: boolean; tools?: number; error?: string } | null>(null);

  const checkConnection = useCallback(async () => {
    setConnectionBusy(true);
    setConnection(null);
    try {
      const result = await testCuaDriverConnection(cuaDriverStatus?.resolvedPath ?? "");
      setConnection({ ok: result.ok, tools: result.tools?.length, error: result.error });
    } catch (error) {
      setConnection({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setConnectionBusy(false);
    }
  }, [cuaDriverStatus?.resolvedPath]);

  const refreshPermissions = useCallback(async () => {
    setPermissionBusy(true);
    setPermissions(null);
    setPermissionError(null);
    try {
      setPermissions(await checkCuaDriverPermissions());
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPermissionBusy(false);
    }
  }, []);

  const refreshCuaDriverStatus = useCallback(async () => {
    setCuaDriverStatusLoading(true);
    setConnection(null);
    setPermissions(null);
    setPermissionError(null);
    try {
      const [status, mcp] = await Promise.all([
        getCuaDriverStatus(),
        getClaudeMcpStatus(repositoryPath ?? null).catch(() => null),
      ]);
      setCuaDriverStatus(status);
      setDriverError(null);
      setRegistration(mcp ? getComputerUseMcpRegistration(mcp).state : null);
    } catch (error) {
      setDriverError(error instanceof Error ? error.message : String(error));
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCuaDriverStatusLoading(false);
    }
  }, [message, repositoryPath]);

  useEffect(() => {
    if (!active) return;
    void refreshCuaDriverStatus();
  }, [active, refreshCuaDriverStatus]);

  const handleComputerUseOneClick = useCallback(async () => {
    setCuaDriverBusy(true);
    try {
      let status = await getCuaDriverStatus();
      setCuaDriverStatus(status);
      if (!status.platformMacos) {
        message.error("仅 macOS 支持该方案（cua-driver 使用系统私有接口实现后台注入）。");
        return;
      }
      let installLog: string | undefined;
      if (!status.installed) {
        installLog = await installCuaDriver();
        status = await getCuaDriverStatus();
        setCuaDriverStatus(status);
      }
      const exe = status.resolvedPath?.trim();
      if (!exe) {
        modal.error({
          title: "仍未找到 cua-driver",
          width: 520,
          content: (
            <pre className="app-mcp-computer-use-install-log">
              {(installLog ?? "无安装日志").slice(-6000)}
            </pre>
          ),
        });
        return;
      }
      await ensureCuaDriverComputerUseMcp(exe, repositoryPath);
      setRegistration("configured");
      await onRefreshMcpList();
      message.success("桌面控制接入已启用，新建 Agent 会话后生效。");
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setCuaDriverBusy(false);
    }
  }, [message, modal, repositoryPath, onRefreshMcpList]);

  const runUpdateCuaDriver = useCallback(async () => {
    setCuaDriverBusy(true);
    let installLog = "";
    try {
      installLog = await updateCuaDriver();
      const next = await getCuaDriverStatus();
      setCuaDriverStatus(next);
      setPermissions(null);
      setPermissionError(null);
      setConnection(null);
      await onRefreshMcpList();
      message.success("桌面控制驱动已更新，请重新自检权限并重启相关 Agent 会话。");
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      modal.error({
        title: "更新失败",
        width: 520,
        content: (
          <pre className="app-mcp-computer-use-install-log">
            {(installLog ? `${err}\n\n--- 安装输出 ---\n${installLog}` : err).slice(-8000)}
          </pre>
        ),
      });
    } finally {
      setCuaDriverBusy(false);
    }
  }, [message, modal, onRefreshMcpList]);

  const handleUpdateCuaDriver = useCallback(() => {
    if (cuaDriverStatus?.platformMacos !== true || !cuaDriverStatus.installed) return;
    modal.confirm({
      title: "更新 cua-driver？",
      content:
        "将重新下载并执行官方 install.sh（与首次安装相同），需要稳定网络；完成后会刷新此处版本与 MCP 列表。是否继续？",
      okText: "更新",
      cancelText: "取消",
      onOk: () => runUpdateCuaDriver(),
    });
  }, [cuaDriverStatus?.installed, cuaDriverStatus?.platformMacos, modal, runUpdateCuaDriver]);

  if (!active) return null;

  const commandPreview =
    cuaDriverStatus?.resolvedPath?.trim() != null && cuaDriverStatus.resolvedPath.trim().length > 0
      ? `${cuaDriverStatus.resolvedPath.trim()} mcp --claude-code-computer-use-compat`
      : "安装后注册为 stdio：cua-driver · mcp --claude-code-computer-use-compat";

  const busy = cuaDriverBusy || permissionBusy || connectionBusy || cuaDriverStatusLoading;
  const denied = permissions?.accessibility === false || permissions?.screenRecording === false;
  const captureFailed = permissions?.screenRecordingCapturable === false || permissions?.directCaptureStatus === "failed";
  const ready = registration === "configured" && connection?.ok && permissions?.accessibility === true && permissions?.screenRecording === true && !captureFailed;
  const status = driverError ? "状态未知" : !cuaDriverStatus ? "检查中…"
    : !cuaDriverStatus.platformMacos ? "当前环境不可用"
      : !cuaDriverStatus.installed ? "待安装"
        : registration == null ? "接入状态未知"
          : registration === "disabled" ? "已禁用"
            : registration === "invalid" ? "配置异常"
              : registration === "missing" ? "待接入"
                : denied ? "需要授权"
                  : captureFailed ? "屏幕捕获不可用"
                    : connection?.ok === false ? "连接异常"
                      : ready ? "已就绪" : connection?.ok ? "已连通" : "已接入";
  const note = registration === "invalid" ? "请在 MCP Hub 修复已有接入配置。"
    : registration === "disabled" ? "启用已有接入后即可继续使用。"
    : cuaDriverStatus?.platformMacos === false ? "请在 macOS 桌面端使用。"
    : denied || captureFailed ? "请在高级设置中检查系统权限。"
    : connection?.ok === false || permissionError ? "检查未通过，详情见高级设置。"
      : "让 Agent 操作本机应用。";

  return (
    <section className={`app-automation-settings app-computer-use-mcp-section${onClose ? " app-automation-settings--popover" : ""}`} aria-label="桌面控制设置">
      <header className="app-automation-settings__header">
        <h2 className="app-automation-settings__title">{onClose ? "桌面控制设置" : "桌面控制"}</h2>
        <span className={`app-automation-settings__status${ready ? " is-ready" : ""}`} role="status">{status}</span>
      </header>
      <p className="app-automation-settings__note">{note}</p>
      <details className="app-automation-settings__advanced">
        <summary>高级设置</summary>
        <div className="app-automation-settings__fields">
          <p className="app-automation-settings__note">接入：Claude Code · {cuaDriverStatus?.versionLine || "版本未知"}</p>
          <pre className="app-automation-settings__code">{commandPreview}</pre>
          <div className="app-automation-settings__actions">
            <Button size="small" disabled={busy} onClick={() => void refreshCuaDriverStatus()}>刷新状态</Button>
            {cuaDriverStatus?.platformMacos && cuaDriverStatus.installed ? (
              <>
                <Button size="small" disabled={busy} onClick={() => void checkConnection()}>连接自检</Button>
                <Button size="small" disabled={busy} onClick={() => void refreshPermissions()}>权限自检</Button>
                <Button size="small" disabled={busy} onClick={handleUpdateCuaDriver}>更新驱动</Button>
              </>
            ) : null}
          </div>
          {cuaDriverStatus?.platformMacos ? (
            <div className="app-automation-settings__actions">
              <Button size="small" onClick={() => void macosOpenPrivacyPane("accessibility").catch((e) => message.warning(String(e)))}>辅助功能授权</Button>
              <Button size="small" onClick={() => void macosOpenPrivacyPane("screenCapture").catch((e) => message.warning(String(e)))}>屏幕录制授权</Button>
            </div>
          ) : null}
          {permissions ? (
            <div className="app-automation-settings__fields" aria-live="polite">
              <p className="app-automation-settings__note">
                辅助功能：{permissions.accessibility === true ? "已授权" : permissions.accessibility === false ? "未授权" : "未知"} ·
                屏幕录制：{permissions.screenRecording === true ? "已授权" : permissions.screenRecording === false ? "未授权" : "未知"}
              </p>
              <p className="app-automation-settings__note">{permissions.hint}</p>
              {permissions.bundleId ? <p className="app-automation-settings__note">权限身份：{permissions.bundleId}</p> : null}
            </div>
          ) : null}
          {permissionError ? <Alert type="warning" showIcon title="权限状态未知" description={permissionError} /> : null}
          {driverError ? <Alert type="warning" showIcon title="驱动状态未知" description={driverError} /> : null}
          {connection ? <Alert type={connection.ok ? "success" : "warning"} showIcon
            title={connection.ok ? `已连通 · ${connection.tools ?? 0} 个工具` : "连接自检失败"}
            description={connection.ok ? "已完成握手与工具发现。实际操作仍需读取目标窗口并验证结果。" : connection.error} /> : null}
          <p className="app-automation-settings__note">{cuaDriverStatus?.hint}</p>
        </div>
      </details>
      <footer className="app-automation-settings__footer">
        {onClose ? <Button size="small" type="text" onClick={onClose}>关闭</Button> : <span />}
        <Button size="small" type="primary" loading={cuaDriverBusy || permissionBusy || connectionBusy}
          disabled={busy || cuaDriverStatus?.platformMacos !== true}
          onClick={() => {
            if (cuaDriverStatus?.installed && registration === "configured") void Promise.all([checkConnection(), refreshPermissions()]);
            else void handleComputerUseOneClick();
          }}>
          {!cuaDriverStatus?.installed ? "一键安装" : registration === "configured" ? "检查状态" : registration === "disabled" ? "启用接入" : registration === "invalid" ? "检查接入" : "接入 Agent"}
        </Button>
      </footer>
    </section>
  );
}
