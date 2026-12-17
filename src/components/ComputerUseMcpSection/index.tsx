import { Alert, App, Button, Segmented, Select, Switch, Tag } from "antd";
import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { collectTauriListeners, safeUnlisten } from "../../utils/safeTauriUnlisten";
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
import {
  COMPUTER_USE_CONFIG_CHANGED_EVENT,
  DEFAULT_COMPUTER_USE_CONFIG,
  deleteComputerUseSkill,
  distillComputerUseTrajectory,
  ensureHybridComputerUseSetup,
  getComputerUseConfig,
  getComputerUseGatewayStatus,
  getHybridComputerUseMcpRegistration,
  listComputerUseDistillationCandidates,
  listComputerUseSkills,
  listSkydiveRunningApps,
  parseComputerUseConfig,
  parseSkydiveSnapshot,
  runSkydiveVisualDemo,
  saveComputerUseConfig,
  setComputerUsePaused,
  setComputerUseSkillStatus,
  showSkydiveCompanion,
  SKYDIVE_STATE_EVENT,
  stopComputerUseGateway,
  type ComputerUseConfig,
  type ComputerUseGatewayStatus,
  type ComputerUseMode,
  type ComputerUseSkillRecord,
  type DistillationCandidate,
  type RunningDesktopApp,
  type SkydiveActionSpeed,
  type SkydiveExecutionMode,
} from "../../services/computerUse";
import { getClaudeMcpStatus } from "../../services/claude";
import "../shared/AutomationSettings.css";
import { GroundingSettings } from "./GroundingSettings";
import "./index.css";

interface Props {
  repositoryPath?: string | null;
  onClose?: () => void;
  /** 为 false 时不拉取状态（例如父级未展示）。 */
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
  const [hybridRegistration, setHybridRegistration] = useState<ComputerUseMcpRegistrationState | null>(null);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [connection, setConnection] = useState<{ ok: boolean; tools?: number; error?: string } | null>(null);

  const [config, setConfig] = useState<ComputerUseConfig>(DEFAULT_COMPUTER_USE_CONFIG);
  const [savingConfig, setSavingConfig] = useState(false);
  const [gatewayStatus, setGatewayStatus] = useState<ComputerUseGatewayStatus | null>(null);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [skills, setSkills] = useState<ComputerUseSkillRecord[]>([]);
  const [candidates, setCandidates] = useState<DistillationCandidate[]>([]);
  const [distillingId, setDistillingId] = useState<string | null>(null);
  const [runningApps, setRunningApps] = useState<RunningDesktopApp[]>([]);
  const [skydiveDemoBusy, setSkydiveDemoBusy] = useState(false);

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

  const refreshAllStatus = useCallback(async () => {
    setCuaDriverStatusLoading(true);
    setConnection(null);
    setPermissions(null);
    setPermissionError(null);
    try {
      const [status, mcp, cfg, gw, skillList, candidateList] = await Promise.all([
        getCuaDriverStatus(),
        getClaudeMcpStatus(repositoryPath ?? null).catch(() => null),
        getComputerUseConfig().catch(() => DEFAULT_COMPUTER_USE_CONFIG),
        getComputerUseGatewayStatus().catch(() => null),
        listComputerUseSkills().catch(() => []),
        listComputerUseDistillationCandidates(5).catch(() => []),
      ]);
      setCuaDriverStatus(status);
      setDriverError(null);
      setRegistration(mcp ? getComputerUseMcpRegistration(mcp).state : null);
      setHybridRegistration(mcp ? getHybridComputerUseMcpRegistration(mcp).state : null);
      setConfig(cfg);
      setGatewayStatus(gw);
      void listSkydiveRunningApps().then(setRunningApps).catch(() => undefined);
      setSkills(skillList);
      setCandidates(candidateList);
    } catch (error) {
      setDriverError(error instanceof Error ? error.message : String(error));
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCuaDriverStatusLoading(false);
    }
  }, [message, repositoryPath]);

  useEffect(() => {
    if (!active) return;
    void refreshAllStatus();
    if (!isTauri()) return;
    let cancelled = false;
    const unsubs: Array<() => void> = [];
    void collectTauriListeners([
      listen<unknown>(COMPUTER_USE_CONFIG_CHANGED_EVENT, (event) => {
        const parsed = parseComputerUseConfig(event.payload);
        if (parsed) setConfig(parsed);
      }),
      listen<unknown>(SKYDIVE_STATE_EVENT, (event) => {
        const parsed = parseSkydiveSnapshot(event.payload);
        if (parsed) {
          setGatewayStatus((prev) => (prev ? { ...prev, paused: parsed.paused } : prev));
        }
      }),
    ]).then((list) => {
      if (cancelled) {
        list.forEach(safeUnlisten);
      } else {
        unsubs.push(...list);
      }
    });
    return () => {
      cancelled = true;
      unsubs.forEach(safeUnlisten);
    };
  }, [active, refreshAllStatus]);

  const persistConfig = useCallback(
    async (next: ComputerUseConfig) => {
      setSavingConfig(true);
      setConfig(next);
      try {
        const saved = await saveComputerUseConfig(next);
        setConfig(saved);
        if (saved.mode === "cua_only") {
          const gw = await stopComputerUseGateway().catch(() => null);
          if (gw) setGatewayStatus(gw);
        }
        message.success("桌面控制配置已保存。");
        return true;
      } catch (e) {
        const fallback = await getComputerUseConfig().catch(() => DEFAULT_COMPUTER_USE_CONFIG);
        setConfig(fallback);
        message.error(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setSavingConfig(false);
      }
    },
    [message],
  );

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
      if (config.mode === "hybrid") {
        const gw = await ensureHybridComputerUseSetup(exe, repositoryPath);
        setGatewayStatus(gw);
        setRegistration("configured");
        setHybridRegistration("configured");
        message.success("智能混合桌面控制已启用（R0-R3 路由 + 批量执行 + S4 技能进化），新建会话生效。");
      } else {
        await ensureCuaDriverComputerUseMcp(exe, repositoryPath);
        setRegistration("configured");
        message.success("桌面控制驱动接入已启用，新建 Agent 会话后生效。");
      }
      await onRefreshMcpList();
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setCuaDriverBusy(false);
    }
  }, [config.mode, message, modal, repositoryPath, onRefreshMcpList]);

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

  const handleTogglePaused = useCallback(
    async (nextPaused: boolean) => {
      setPauseBusy(true);
      try {
        const nextGateway = await setComputerUsePaused(nextPaused);
        setGatewayStatus(nextGateway);
        message.info(
          nextPaused
            ? "已暂停，排队中的操作已取消"
            : "已恢复，可发起新操作",
        );
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        setPauseBusy(false);
      }
    },
    [message],
  );

  const handleSkillStatusToggle = useCallback(
    async (skill: ComputerUseSkillRecord, nextStatus: ComputerUseSkillRecord["status"]) => {
      try {
        await setComputerUseSkillStatus(skill.id, nextStatus);
        const [nextSkills, gw] = await Promise.all([
          listComputerUseSkills(),
          getComputerUseGatewayStatus().catch(() => null),
        ]);
        setSkills(nextSkills);
        if (gw) setGatewayStatus(gw);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      }
    },
    [message],
  );

  const handleDeleteSkill = useCallback(
    async (skill: ComputerUseSkillRecord) => {
      try {
        await deleteComputerUseSkill(skill.id);
        const [nextSkills, gw] = await Promise.all([
          listComputerUseSkills(),
          getComputerUseGatewayStatus().catch(() => null),
        ]);
        setSkills(nextSkills);
        if (gw) setGatewayStatus(gw);
        message.success(`已移除技能「${skill.displayName}」`);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      }
    },
    [message],
  );

  const handleDistillCandidate = useCallback(
    async (cand: DistillationCandidate) => {
      setDistillingId(cand.latestTrajectoryId);
      try {
        const created = await distillComputerUseTrajectory(cand.latestTrajectoryId);
        const [nextSkills, nextCandidates, gw] = await Promise.all([
          listComputerUseSkills().catch(() => []),
          listComputerUseDistillationCandidates(5).catch(() => []),
          getComputerUseGatewayStatus().catch(() => null),
        ]);
        setSkills(nextSkills);
        setCandidates(nextCandidates);
        if (gw) setGatewayStatus(gw);
        message.success(`已沉淀为可复用技能「${created.displayName}」`);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        setDistillingId(null);
      }
    },
    [message],
  );

  if (!active) return null;

  const isHybrid = config.mode === "hybrid";
  const commandPreview = isHybrid
    ? gatewayStatus?.running && gatewayStatus.url
      ? `Streamable HTTP: ${gatewayStatus.url} · 底层驱动: ${cuaDriverStatus?.resolvedPath?.trim() || "cua-driver"} mcp`
      : "启用后自动启动内置 Rust 混合网关（R0-R3 路由 + 批量执行 + S4 技能）并同步路由 Skill"
    : cuaDriverStatus?.resolvedPath?.trim()
      ? `${cuaDriverStatus.resolvedPath.trim()} mcp`
      : "安装后注册为 stdio：cua-driver mcp";

  const busy = cuaDriverBusy || permissionBusy || connectionBusy || cuaDriverStatusLoading || savingConfig;
  const denied = permissions?.accessibility === false || permissions?.screenRecording === false;
  const captureFailed = permissions?.screenRecordingCapturable === false || permissions?.directCaptureStatus === "failed";
  const effectiveConfigured = isHybrid
    ? registration === "configured" && hybridRegistration === "configured" && gatewayStatus?.running === true
    : registration === "configured";
  const ready =
    effectiveConfigured &&
    connection?.ok &&
    permissions?.accessibility === true &&
    permissions?.screenRecording === true &&
    !captureFailed;

  const status = driverError
    ? "状态未知"
    : !cuaDriverStatus
      ? "检查中…"
      : !cuaDriverStatus.platformMacos
        ? "当前环境不可用"
        : !cuaDriverStatus.installed
          ? "待安装"
          : registration == null
            ? "接入状态未知"
            : registration === "disabled"
              ? "已禁用"
              : registration === "invalid"
                ? "配置异常"
                : !effectiveConfigured
                  ? "待接入"
                  : denied
                    ? "需要授权"
                    : captureFailed
                      ? "屏幕捕获不可用"
                      : connection?.ok === false
                        ? "连接异常"
                        : ready
                          ? "已就绪"
                          : connection?.ok
                            ? "已连通"
                            : "已接入";

  const activeSkillCount = gatewayStatus?.activeSkillCount ?? 0;
  const staleSkillCount = gatewayStatus?.staleSkillCount ?? 0;
  const candidateTrajectoryCount = gatewayStatus?.candidateTrajectoryCount ?? 0;
  const note =
    registration === "invalid"
      ? "请在 MCP Hub 修复已有接入配置。"
      : registration === "disabled"
        ? "启用已有接入后即可继续使用。"
        : cuaDriverStatus?.platformMacos === false
          ? "请在 macOS 桌面端使用。"
          : denied || captureFailed
            ? "请在高级设置中检查系统权限。"
            : connection?.ok === false || permissionError
              ? "检查未通过，详情见高级设置。"
              : isHybrid
                ? `智能混合模式（持久管道 · 增量快照 · OCR 自愈 · 已沉淀 ${activeSkillCount} 个技能${staleSkillCount > 0 ? ` · ${staleSkillCount} 个待重演` : ""}${candidateTrajectoryCount > 0 ? ` · ${candidateTrajectoryCount} 条可提炼轨迹` : ""}）。`
                : "直连驱动模式（仅 Cua 后台操控）。";

  return (
    <section
      className={`app-automation-settings app-computer-use-mcp-section${onClose ? " app-automation-settings--popover" : ""}`}
      aria-label="桌面控制设置"
    >
      <header className="app-automation-settings__header">
        <h2 className="app-automation-settings__title">{onClose ? "桌面控制设置" : "桌面控制"}</h2>
        <span className={`app-automation-settings__status${ready ? " is-ready" : ""}`} role="status">
          {status}
        </span>
      </header>
      <p className="app-automation-settings__note">{note}</p>
      {gatewayStatus?.running || gatewayStatus?.paused ? (
        <Alert
          type={gatewayStatus.paused ? "warning" : "info"}
          showIcon
          style={{ marginBottom: 8 }}
          message={gatewayStatus.paused ? "桌面自动操作已暂停（人工接管中）" : "桌面自动操作运行中"}
          description={
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span className="app-automation-settings__note">
                {gatewayStatus.paused
                  ? "已发出的动作或脚本可能仍会完成。请核对窗口后再接管，恢复后旧任务不会自动继续。"
                  : "如遇敏感弹窗或需手动操作，可一键暂停并由你接管。"}
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                {gatewayStatus.paused ? (
                  <Button
                    size="small"
                    type="primary"
                    loading={pauseBusy}
                    onClick={() => void handleTogglePaused(false)}
                  >
                    允许新的桌面操作
                  </Button>
                ) : (
                  <Button
                    size="small"
                    danger
                    loading={pauseBusy}
                    onClick={() => void handleTogglePaused(true)}
                  >
                    暂停并由我接管
                  </Button>
                )}
              </div>
            </div>
          }
        />
      ) : null}
      <details className="app-automation-settings__advanced">
        <summary>高级设置</summary>
        <div className="app-automation-settings__fields">
          <div className="app-automation-settings__actions">
            <Segmented
              size="small"
              value={config.mode}
              disabled={busy}
              options={[
                { label: "智能混合（推荐）", value: "hybrid" },
                { label: "仅 Cua 驱动", value: "cua_only" },
              ]}
              onChange={(val) => {
                const nextMode = val as ComputerUseMode;
                void persistConfig({ ...config, mode: nextMode });
              }}
            />
          </div>

          <p className="app-automation-settings__note">
            驱动：{cuaDriverStatus?.versionLine || "版本未知"}
            {isHybrid ? ` · 路由 Skill：${gatewayStatus?.routerSkillInstalled ? "已同步" : "未同步"}` : ""}
          </p>
          <pre className="app-automation-settings__code">{commandPreview}</pre>

          <div className="app-automation-settings__actions">
            <Button size="small" disabled={busy} onClick={() => void refreshAllStatus()}>
              刷新状态
            </Button>
            {cuaDriverStatus?.platformMacos && cuaDriverStatus.installed ? (
              <>
                <Button size="small" disabled={busy} onClick={() => void checkConnection()}>
                  连接自检
                </Button>
                <Button size="small" disabled={busy} onClick={() => void refreshPermissions()}>
                  权限自检
                </Button>
                <Button size="small" disabled={busy} onClick={handleUpdateCuaDriver}>
                  更新驱动
                </Button>
              </>
            ) : null}
          </div>

          {cuaDriverStatus?.platformMacos ? (
            <div className="app-automation-settings__actions">
              <Button
                size="small"
                onClick={() => void macosOpenPrivacyPane("accessibility").catch((e) => message.warning(String(e)))}
              >
                辅助功能授权
              </Button>
              <Button
                size="small"
                onClick={() => void macosOpenPrivacyPane("screenCapture").catch((e) => message.warning(String(e)))}
              >
                屏幕录制授权
              </Button>
            </div>
          ) : null}

          {isHybrid ? (
            <div className="app-automation-settings__fields">
              <div className="app-automation-settings__row">
                <span title="加速原生文本框读写、按钮点击和文字校验。预热期间或没有辅助功能权限时使用原有驱动。">原生控件加速</span>
                <Switch
                  size="small"
                  checked={config.nativeAxActions}
                  disabled={busy}
                  onChange={(checked) => void persistConfig({ ...config, nativeAxActions: checked })}
                />
              </div>
              <div className="app-automation-settings__row">
                <span>增量快照加速（Diff）</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.incrementalDiffReads}
                  onChange={(checked) => void persistConfig({ ...config, incrementalDiffReads: checked })}
                />
              </div>
              <div className="app-automation-settings__row">
                <span>自绘界面 OCR 识别与自愈</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.autoVisualRegionsOnEmptyAx}
                  onChange={(checked) => void persistConfig({ ...config, autoVisualRegionsOnEmptyAx: checked })}
                />
              </div>
              <GroundingSettings
                value={config.grounding}
                disabled={busy}
                onSave={(grounding) => persistConfig({ ...config, grounding })}
              />
              <div className="app-automation-settings__row">
                <span>动作失败后自动恢复</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.microReflection}
                  onChange={(checked) => void persistConfig({ ...config, microReflection: checked })}
                />
              </div>
              <div className="app-automation-settings__row">
                <span>网页优先 DOM（R1）</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.preferBrowserDomRoute}
                  onChange={(checked) => void persistConfig({ ...config, preferBrowserDomRoute: checked })}
                />
              </div>
              <div className="app-automation-settings__row">
                <span>代码级安全围栏</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.safetyGuardEnabled}
                  onChange={(checked) => void persistConfig({ ...config, safetyGuardEnabled: checked })}
                />
              </div>
              <div className="app-automation-settings__row">
                <span>后台受阻时短暂前台兜底</span>
                <Switch
                  size="small"
                  disabled={busy}
                  checked={config.allowForegroundFallback}
                  onChange={(checked) => void persistConfig({ ...config, allowForegroundFallback: checked })}
                />
              </div>

              <div className="app-automation-settings__fields">
                <p className="app-automation-settings__note">Skydive 视觉协同与安全护栏</p>
                <div className="app-automation-settings__actions">
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() =>
                      void showSkydiveCompanion(false).catch((e) =>
                        message.error(e instanceof Error ? e.message : String(e)),
                      )
                    }
                  >
                    打开 Skydive 浮窗
                  </Button>
                  <Button
                    size="small"
                    loading={skydiveDemoBusy}
                    disabled={busy || skydiveDemoBusy}
                    onClick={() => {
                      setSkydiveDemoBusy(true);
                      void runSkydiveVisualDemo()
                        .catch((e) => message.error(e instanceof Error ? e.message : String(e)))
                        .finally(() => setSkydiveDemoBusy(false));
                    }}
                  >
                    体验 Skydive 预演效果
                  </Button>
                </div>
                <div className="app-automation-settings__row">
                  <span>屏幕视觉叠加层（光晕 / 光标 / 标注）</span>
                  <Switch
                    size="small"
                    disabled={busy}
                    checked={config.skydiveEnabled}
                    onChange={(checked) => void persistConfig({ ...config, skydiveEnabled: checked })}
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>执行模式</span>
                  <Segmented
                    size="small"
                    disabled={busy}
                    value={config.skydiveExecutionMode}
                    options={[
                      { label: "后台无感", value: "background" },
                      { label: "前台协同", value: "drive" },
                      { label: "预演模式", value: "dry_run" },
                    ]}
                    onChange={(val) =>
                      void persistConfig({ ...config, skydiveExecutionMode: val as SkydiveExecutionMode })
                    }
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>动作节奏</span>
                  <Segmented
                    size="small"
                    disabled={busy}
                    value={config.skydiveActionSpeed}
                    options={[
                      { label: "极速", value: "instant" },
                      { label: "标准", value: "normal" },
                      { label: "演示", value: "deliberate" },
                    ]}
                    onChange={(val) =>
                      void persistConfig({ ...config, skydiveActionSpeed: val as SkydiveActionSpeed })
                    }
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>高风险操作实时确认卡片</span>
                  <Switch
                    size="small"
                    disabled={busy}
                    checked={config.skydiveInteractiveSafety}
                    onChange={(checked) => void persistConfig({ ...config, skydiveInteractiveSafety: checked })}
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>全局双击 Esc 紧急急停</span>
                  <Switch
                    size="small"
                    disabled={busy}
                    checked={config.skydiveDoubleEscStop}
                    onChange={(checked) => void persistConfig({ ...config, skydiveDoubleEscStop: checked })}
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>协同模式下手动操作自动让权</span>
                  <Switch
                    size="small"
                    disabled={busy}
                    checked={config.skydiveUserOverrideOnInput}
                    onChange={(checked) => void persistConfig({ ...config, skydiveUserOverrideOnInput: checked })}
                  />
                </div>
                <div className="app-automation-settings__row">
                  <span>隐私锁窗（仅允许单个应用）</span>
                  <Select
                    size="small"
                    showSearch
                    allowClear
                    disabled={busy}
                    style={{ width: 200 }}
                    placeholder="选择运行中的应用（留空不限）"
                    value={config.skydivePrivateScopeApp ?? undefined}
                    options={[
                      ...(config.skydivePrivateScopeApp &&
                      !runningApps.some((a) => a.name === config.skydivePrivateScopeApp)
                        ? [{ label: config.skydivePrivateScopeApp, value: config.skydivePrivateScopeApp }]
                        : []),
                      ...runningApps.map((a) => ({ label: a.name, value: a.name })),
                    ]}
                    onChange={(val) =>
                      void persistConfig({
                        ...config,
                        skydivePrivateScopeApp: val ? String(val) : null,
                      })
                    }
                    onOpenChange={(open) => {
                      if (open) {
                        void listSkydiveRunningApps().then(setRunningApps).catch(() => undefined);
                      }
                    }}
                  />
                </div>
              </div>

              {candidates.length > 0 ? (
                <div className="app-automation-settings__fields">
                  <p className="app-automation-settings__note">待沉淀高频轨迹（{candidates.length}）</p>
                  {candidates.slice(0, 4).map((cand) => (
                    <div key={cand.latestTrajectoryId} className="app-automation-settings__row">
                      <span className="app-automation-settings__note">
                        {cand.sampleGoal || cand.appBundleId || "多步桌面流程"}（成功 {cand.runCount} 次 · 均耗{" "}
                        {cand.avgDurationMs}ms）
                      </span>
                      <Button
                        size="small"
                        type="link"
                        loading={distillingId === cand.latestTrajectoryId}
                        disabled={busy || distillingId !== null}
                        onClick={() => void handleDistillCandidate(cand)}
                      >
                        一键沉淀
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}

              {skills.length > 0 ? (
                <div className="app-automation-settings__fields">
                  <p className="app-automation-settings__note">S4 已沉淀应用技能（{skills.length}）</p>
                  {skills.slice(0, 6).map((skill) => (
                    <div key={skill.id} className="app-automation-settings__actions">
                      <Tag color={skill.status === "active" ? "green" : skill.status === "stale" ? "orange" : "default"}>
                        {skill.status}
                      </Tag>
                      <span className="app-automation-settings__note">
                        {skill.displayName}（成功 {skill.successCount} / 失败 {skill.failureCount}
                        {skill.avgDurationMs > 0 ? ` · 均耗 ${skill.avgDurationMs}ms` : ""}）
                      </span>
                      {skill.status === "stale" || skill.status === "disabled" ? (
                        <Button size="small" type="link" onClick={() => void handleSkillStatusToggle(skill, "active")}>
                          恢复
                        </Button>
                      ) : (
                        <Button size="small" type="link" onClick={() => void handleSkillStatusToggle(skill, "disabled")}>
                          停用
                        </Button>
                      )}
                      <Button size="small" type="link" danger onClick={() => void handleDeleteSkill(skill)}>
                        删除
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {permissions ? (
            <div className="app-automation-settings__fields" aria-live="polite">
              <p className="app-automation-settings__note">
                辅助功能：
                {permissions.accessibility === true ? "已授权" : permissions.accessibility === false ? "未授权" : "未知"} ·
                屏幕录制：
                {permissions.screenRecording === true ? "已授权" : permissions.screenRecording === false ? "未授权" : "未知"}
              </p>
              <p className="app-automation-settings__note">{permissions.hint}</p>
              {permissions.bundleId ? <p className="app-automation-settings__note">权限身份：{permissions.bundleId}</p> : null}
            </div>
          ) : null}
          {permissionError ? <Alert type="warning" showIcon title="权限状态未知" description={permissionError} /> : null}
          {driverError ? <Alert type="warning" showIcon title="驱动状态未知" description={driverError} /> : null}
          {connection ? (
            <Alert
              type={connection.ok ? "success" : "warning"}
              showIcon
              title={connection.ok ? `已连通 · ${connection.tools ?? 0} 个工具` : "连接自检失败"}
              description={connection.ok ? "已完成握手与工具发现。实际操作仍需读取目标窗口并验证结果。" : connection.error}
            />
          ) : null}
          <p className="app-automation-settings__note">{cuaDriverStatus?.hint}</p>
        </div>
      </details>
      <footer className="app-automation-settings__footer">
        {onClose ? (
          <Button size="small" type="text" onClick={onClose}>
            关闭
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="small"
          type="primary"
          loading={cuaDriverBusy || permissionBusy || connectionBusy}
          disabled={busy || cuaDriverStatus?.platformMacos !== true}
          onClick={() => {
            if (cuaDriverStatus?.installed && effectiveConfigured) {
              void Promise.all([checkConnection(), refreshPermissions()]);
            } else {
              void handleComputerUseOneClick();
            }
          }}
        >
          {!cuaDriverStatus?.installed
            ? "一键安装"
            : effectiveConfigured
              ? "检查状态"
              : registration === "disabled"
                ? "启用接入"
                : registration === "invalid"
                  ? "检查接入"
                  : isHybrid
                    ? "启用混合模式"
                    : "接入 Agent"}
        </Button>
      </footer>
    </section>
  );
}
