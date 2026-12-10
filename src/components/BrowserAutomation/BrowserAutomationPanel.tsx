import { Alert, Button, Input, Segmented, Switch } from "antd";
import type { StagehandStartOptions } from "../../services/stagehandBrowse";
import type { useStagehandBrowse } from "../../hooks/useStagehandBrowse";
import "../shared/AutomationSettings.css";

export type BrowserAutomationPanelProps = {
  automation: ReturnType<typeof useStagehandBrowse>;
  disabled?: boolean;
  onClose: () => void;
};

export function BrowserAutomationPanel({ automation, disabled = false, onClose }: BrowserAutomationPanelProps) {
  const running = automation.status === "running" || automation.status === "starting" || automation.status === "stopping";
  const inputsDisabled = disabled || automation.busy || automation.status === "stopping";
  const ready = automation.readiness.length > 0 && automation.readiness.every((item) => item.ok);
  const status = running ? automation.statusHint : !automation.probe ? "检查中…" : ready ? "已就绪" : "待安装";

  return (
    <section className="app-automation-settings app-automation-settings--popover" aria-label="浏览器设置">
      <header className="app-automation-settings__header">
        <h2 className="app-automation-settings__title">浏览器设置</h2>
        <span className={`app-automation-settings__status${ready ? " is-ready" : ""}`} role="status">{status}</span>
      </header>
      <p className="app-automation-settings__note">让 Agent 操作网页与表单。</p>
      {running ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message={
            automation.pageTitle || automation.pageUrl
              ? `运行中：${automation.pageTitle || automation.pageUrl}（${automation.pageCount} 个标签）`
              : "浏览器自动化运行中"
          }
          description={
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {automation.logs.length > 0 ? (
                <span className="app-automation-settings__note">
                  最新轨迹：{automation.logs[automation.logs.length - 1]?.text}
                </span>
              ) : (
                <span className="app-automation-settings__note">
                  如需人工登录、过验证码或确认支付，可直接在浏览器窗口操作后告知 Agent 继续。
                </span>
              )}
              <div style={{ display: "flex", gap: 6 }}>
                <Button size="small" disabled={inputsDisabled} onClick={() => void automation.refresh()}>
                  刷新页面状态
                </Button>
                <Button size="small" danger disabled={inputsDisabled} onClick={() => void automation.stop()}>
                  停止接管
                </Button>
              </div>
            </div>
          }
        />
      ) : null}
      <div className="app-automation-settings__fields">
        <div className="app-automation-settings__field">
          <span>运行方式</span>
          <Segmented size="small" block value={automation.env ?? "local"} disabled={inputsDisabled}
            onChange={(value) => automation.setEnv(String(value) as StagehandStartOptions["env"])}
            options={[{ label: "本地", value: "local" }, { label: "已有浏览器", value: "cdp" }, { label: "云端", value: "browserbase" }]} />
        </div>
        {automation.env === "cdp" ? (
          <label className="app-automation-settings__field">
            调试地址
            <Input size="small" value={automation.cdpUrl} onChange={(event) => automation.setCdpUrl(event.target.value)}
              placeholder="9222 或调试 URL" disabled={inputsDisabled} />
          </label>
        ) : null}
        {automation.env === "browserbase" ? (
          <label className="app-automation-settings__field">
            云端密钥
            <Input.Password size="small" value={automation.browserbaseApiKey}
              onChange={(event) => automation.setBrowserbaseApiKey(event.target.value)} placeholder="Browserbase API Key" disabled={inputsDisabled} />
          </label>
        ) : null}
      </div>
      <details className="app-automation-settings__advanced" open={automation.advancedOpen}
        onToggle={(event) => automation.setAdvancedOpen(event.currentTarget.open)}>
        <summary>高级设置</summary>
        <div className="app-automation-settings__fields">
          {automation.env === "browserbase" ? (
            <label className="app-automation-settings__field">云端项目 ID
              <Input size="small" value={automation.browserbaseProjectId}
                onChange={(event) => automation.setBrowserbaseProjectId(event.target.value)}
                placeholder="可选，使用指定 Browserbase 项目" disabled={inputsDisabled} />
            </label>
          ) : null}
          {automation.env !== "cdp" ? (
            <>
              <div className="app-automation-settings__row">
                <span>显示窗口</span><Switch size="small" checked={automation.headed} disabled={inputsDisabled} onChange={automation.setHeaded} />
              </div>
              <div className="app-automation-settings__row">
                <span>保留登录状态</span><Switch size="small" checked={automation.persistAuth} disabled={inputsDisabled} onChange={automation.setPersistAuth} />
              </div>
              {automation.persistAuth ? (
                <label className="app-automation-settings__field">登录档案
                  <Input size="small" value={automation.authProfile} onChange={(event) => automation.setAuthProfile(event.target.value)} placeholder="default" disabled={inputsDisabled} />
                </label>
              ) : null}
            </>
          ) : null}
          <label className="app-automation-settings__field">默认网址
            <Input size="small" value={automation.urlDraft} onChange={(event) => automation.setUrlDraft(event.target.value)} placeholder="https://example.com" disabled={inputsDisabled} />
          </label>
          <label className="app-automation-settings__field">模型
            <Input size="small" value={automation.model} onChange={(event) => automation.setModel(event.target.value)} placeholder="模型名称（可选）" disabled={inputsDisabled} />
          </label>
          <label className="app-automation-settings__field">模型密钥
            <Input.Password size="small" value={automation.modelApiKey} onChange={(event) => automation.setModelApiKey(event.target.value)} placeholder="用于智能操作与提取" disabled={inputsDisabled} />
          </label>
          <label className="app-automation-settings__field">域名白名单（留空不限制）
            <Input size="small" value={automation.allowedOriginsText} onChange={(event) => automation.setAllowedOriginsText(event.target.value)} placeholder="如 localhost:*, *.example.com（逗号或分号分隔）" disabled={inputsDisabled} />
          </label>
          <label className="app-automation-settings__field">域名黑名单（优先拦截）
            <Input size="small" value={automation.blockedOriginsText} onChange={(event) => automation.setBlockedOriginsText(event.target.value)} placeholder="如 *.bank.com, admin.internal" disabled={inputsDisabled} />
          </label>
          <div className="app-automation-settings__row">
            <span>允许访问本地 file:// 文件</span>
            <Switch size="small" aria-label="允许访问本地 file:// 文件" checked={automation.allowFileUrls} disabled={inputsDisabled} onChange={automation.setAllowFileUrls} />
          </div>
          <div className="app-automation-settings__row">
            <span>自动更新运行时</span><Switch size="small" aria-label="自动更新运行时" checked={automation.autoUpdate} disabled={inputsDisabled} onChange={automation.setAutoUpdate} />
          </div>
          <p className="app-automation-settings__note">启动浏览器前每 24 小时检查并更新一次，运行中延后更新。修改后点击保存。</p>
          <div className="app-automation-settings__actions">
            {ready ? <Button size="small" disabled={inputsDisabled || running} onClick={() => void automation.updateRuntime()}>立即更新</Button> : null}
            <Button size="small" disabled={inputsDisabled} onClick={() => void automation.refresh()}>刷新状态</Button>
            {ready ? <Button size="small" disabled={inputsDisabled} onClick={() => void automation.installCli()}>重新安装</Button> : null}
            {running ? <Button size="small" danger disabled={inputsDisabled} onClick={() => void automation.stop()}>停止浏览器</Button> : null}
          </div>
          <p className="app-automation-settings__note">{automation.probeHint}</p>
          {running && automation.pageUrl ? <p className="app-automation-settings__note">{automation.pageTitle || automation.pageUrl} · {automation.pageCount} 个标签</p> : null}
          {automation.latestReport?.found ? <p className="app-automation-settings__note">最近验收：{automation.latestReport.passed ? "通过" : "未通过"} · {automation.latestReport.summary}</p> : null}
          {automation.logs.length > 0 ? <pre className="app-automation-settings__code">{automation.logs.slice(-4).map((line) => line.text).join("\n")}</pre> : null}
        </div>
      </details>
      <footer className="app-automation-settings__footer">
        <Button size="small" type="text" onClick={onClose}>关闭</Button>
        <Button size="small" type="primary" loading={automation.busy}
          disabled={disabled || automation.status === "stopping" || (ready && !automation.dirty)}
          onClick={() => void (ready ? automation.saveConfig() : automation.installCli())}>
          {ready ? "保存" : "一键安装"}
        </Button>
      </footer>
    </section>
  );
}
