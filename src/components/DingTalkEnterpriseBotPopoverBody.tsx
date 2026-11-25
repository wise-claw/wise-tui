import { Alert, Button, Collapse, Divider, Input, Popconfirm, Space, Typography, message } from "antd";
import { CopyOutlined, DeleteOutlined, PoweroffOutlined } from "@ant-design/icons";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { openExternalUrl } from "../services/openExternal";
import {
  clearDingTalkEnterpriseBotConfig,
  dingtalkEnterpriseBotOtoSendMarkdown,
  dingtalkEnterpriseBotPing,
  loadDingTalkEnterpriseBotConfig,
  saveDingTalkEnterpriseBotConfig,
  type DingTalkEnterpriseBotStoredConfig,
} from "../services/dingtalkEnterpriseBot";
import { WISE_AUTOMATION_MARKER_DINGTALK_V1 } from "../constants/dingtalkWiseAutomation";
import { wiseNotificationIngestWithPet, wisePushStart, wisePushStop } from "../services/wiseMascot";
import "./DingTalkEnterpriseBotPopoverBody.css";

const DOC_CREATE = "https://open.dingtalk.com/document/orgapp/the-creation-and-installation-of-the-application-robot-in-the.md";
const DOC_ACCESS_TOKEN = "https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app";
const DOC_ROBOT_OVERVIEW = "https://open.dingtalk.com/document/orgapp/robot-overview";
const DOC_QUERY_USER = "https://developers.dingtalk.com/document/orgapp/query-user-details";
const URL_DEV_CONSOLE = "https://open-dev.dingtalk.com/";
const URL_ADMIN_CONTACT = "https://oa.dingtalk.com/#/contacts";
/** 钉钉推荐：Stream 模式推送服务端 */
const DOC_DINGTALK_STREAM_PUSH = "https://open.dingtalk.com/document/orgapp/develop-stream-mode-push-server";
/** 机器人接收消息（事件字段说明） */
const DOC_ROBOT_RECEIVE_MESSAGE = "https://developers.dingtalk.com/document/orgapp/robot-receive-message";

const QUICK_COMMAND_EXAMPLES = [
  { command: "查询仓库", desc: "返回当前 Wise 已添加仓库的 Markdown 列表" },
  { command: "新建会话", desc: "为默认仓库新建空白执行会话（可附带仓库名，如「新建会话 my-app」）" },
  { command: "切换仓库 my-app", desc: "跨项目匹配仓库名并自动切换侧栏与绑定执行会话" },
] as const;

function FieldGuide({ children }: { children: ReactNode }) {
  return <div className="app-dingtalk-ebot-popover__field-guide">{children}</div>;
}

export type DingTalkEnterpriseBotSection = "config" | "debug" | "push" | "docs";

export interface DingTalkEnterpriseBotPopoverBodyProps {
  compact?: boolean;
  initialSection?: DingTalkEnterpriseBotSection;
  streamRunning?: boolean;
  onConfigChange?: (configured: boolean) => void;
  onSaveAndStart?: () => void | Promise<void>;
}

function buildDingTalkAutomationIngestSampleBody(dingTalkUserIdPlaceholder: string): string {
  return JSON.stringify(
    {
      wiseAutomation: WISE_AUTOMATION_MARKER_DINGTALK_V1,
      dingTalkUserId: dingTalkUserIdPlaceholder,
      prompt: "用一句话回复「收到」即可。",
      repositoryName: "",
    },
    null,
    2,
  );
}

export function DingTalkEnterpriseBotPopoverBody({
  compact = false,
  initialSection = "config",
  streamRunning = false,
  onConfigChange,
  onSaveAndStart,
}: DingTalkEnterpriseBotPopoverBodyProps) {
  const loadedRef = useRef<DingTalkEnterpriseBotStoredConfig | null>(null);
  const [appKey, setAppKey] = useState("");
  const [appSecretInput, setAppSecretInput] = useState("");
  const [robotCode, setRobotCode] = useState("");
  const [defaultUserId, setDefaultUserId] = useState("");
  const [testUserId, setTestUserId] = useState("");
  const [testTitle, setTestTitle] = useState("Wise 通知");
  const [testText, setTestText] = useState("这是一条来自 Wise 的测试 Markdown。\n\n处理完成后可由你的业务逻辑调用本接口将结果发回钉钉。");
  const [loading, setLoading] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [debugIngestJson, setDebugIngestJson] = useState("");
  const [pushWsUrl, setPushWsUrl] = useState("");
  const [pushBearerToken, setPushBearerToken] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    void (async () => {
      const cfg = await loadDingTalkEnterpriseBotConfig();
      loadedRef.current = cfg;
      if (cfg) {
        setAppKey(cfg.appKey ?? "");
        setRobotCode(cfg.robotCode ?? "");
        setDefaultUserId(cfg.defaultUserId ?? "");
        setTestUserId(cfg.defaultUserId ?? "");
      }
      setHydrated(true);
    })();
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    setDebugIngestJson((prev) => {
      if (prev.trim() !== "") return prev;
      const uid = defaultUserId.trim() || testUserId.trim() || "你的钉钉userid";
      return buildDingTalkAutomationIngestSampleBody(uid);
    });
  }, [hydrated, defaultUserId, testUserId]);

  const effectiveSecret =
    appSecretInput.trim().length > 0 ? appSecretInput.trim() : loadedRef.current?.appSecret?.trim() ?? "";
  const canSave = Boolean(appKey.trim() && effectiveSecret && robotCode.trim());
  const hasStoredConfig = Boolean(loadedRef.current?.appKey?.trim());

  const persistConfig = useCallback(async (): Promise<boolean> => {
    const secret =
      appSecretInput.trim().length > 0 ? appSecretInput.trim() : loadedRef.current?.appSecret?.trim() ?? "";
    if (!appKey.trim()) {
      message.warning("请填写 AppKey");
      return false;
    }
    if (!secret) {
      message.warning("请填写 AppSecret，或沿用已保存密钥（本次不改密钥时留空）");
      return false;
    }
    if (!robotCode.trim()) {
      message.warning("请填写 robotCode");
      return false;
    }
    const next: DingTalkEnterpriseBotStoredConfig = {
      appKey: appKey.trim(),
      appSecret: secret,
      robotCode: robotCode.trim(),
      defaultUserId: defaultUserId.trim() || undefined,
    };
    await saveDingTalkEnterpriseBotConfig(next);
    loadedRef.current = next;
    setAppSecretInput("");
    if (defaultUserId.trim() && !testUserId.trim()) {
      setTestUserId(defaultUserId.trim());
    }
    onConfigChange?.(true);
    return true;
  }, [appKey, appSecretInput, defaultUserId, onConfigChange, robotCode, testUserId]);

  const handleSave = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const saved = await persistConfig();
      if (saved) {
        setFeedback({ type: "success", text: "钉钉配置已保存" });
        void message.success("钉钉配置已保存");
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [persistConfig]);

  const handleSaveAndStart = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const saved = await persistConfig();
      if (!saved) return;
      await onSaveAndStart?.();
      setFeedback({ type: "success", text: "配置已保存，正在连接钉钉 Stream 网关" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [onSaveAndStart, persistConfig]);

  const handleClear = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      await clearDingTalkEnterpriseBotConfig();
      loadedRef.current = null;
      setAppKey("");
      setAppSecretInput("");
      setRobotCode("");
      setDefaultUserId("");
      setTestUserId("");
      onConfigChange?.(false);
      void message.success("已清空钉钉配置");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [onConfigChange]);

  const handlePing = useCallback(async () => {
    const secret =
      appSecretInput.trim().length > 0 ? appSecretInput.trim() : loadedRef.current?.appSecret?.trim() ?? "";
    if (!appKey.trim() || !secret) {
      message.warning("请先填写 AppKey 与 AppSecret（或沿用已保存密钥）");
      return;
    }
    setLoading(true);
    setFeedback(null);
    try {
      await dingtalkEnterpriseBotPing(appKey, secret);
      setFeedback({ type: "success", text: "凭证校验通过（Access Token 获取成功）" });
      void message.success("钉钉凭证校验通过");
    } catch (e) {
      const msg = typeof e === "string" ? e : e instanceof Error ? e.message : "连接失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [appKey, appSecretInput]);

  const handleSendTest = useCallback(async () => {
    const secret =
      appSecretInput.trim().length > 0 ? appSecretInput.trim() : loadedRef.current?.appSecret?.trim() ?? "";
    const uid = testUserId.trim() || defaultUserId.trim();
    if (!appKey.trim() || !secret || !robotCode.trim()) {
      message.warning("请先填写 AppKey、AppSecret、robotCode（或沿用已保存密钥）");
      return;
    }
    if (!uid) {
      message.warning("请填写接收人 userid");
      return;
    }
    setLoading(true);
    setFeedback(null);
    try {
      const r = await dingtalkEnterpriseBotOtoSendMarkdown({
        appKey,
        appSecret: secret,
        robotCode,
        userIds: [uid],
        title: testTitle.trim() || "Wise",
        text: testText.trim() || " ",
      });
      if (r.invalidStaffIdList?.length) {
        const warn = `无效 userid: ${r.invalidStaffIdList.join(", ")}`;
        setFeedback({ type: "error", text: warn });
        void message.warning(warn);
      } else {
        setFeedback({ type: "success", text: `测试消息已发送至 ${uid}` });
        void message.success("测试消息已发送到钉钉");
      }
    } catch (e) {
      const msg = typeof e === "string" ? e : e instanceof Error ? e.message : "发送失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [appKey, appSecretInput, defaultUserId, robotCode, testText, testTitle, testUserId]);

  const handleSimulateGatewayIngest = useCallback(async () => {
    const body = debugIngestJson.trim();
    if (!body.startsWith("{")) {
      message.warning("body 须为 JSON 对象字符串（以 { 开头）");
      return;
    }
    setLoading(true);
    setFeedback(null);
    try {
      const sid =
        typeof globalThis.crypto?.randomUUID === "function"
          ? `dingtalk-debug-${globalThis.crypto.randomUUID()}`
          : `dingtalk-debug-${Date.now()}`;
      await wiseNotificationIngestWithPet({
        conversationId: "dingtalk-e2e-debug",
        body,
        serverMsgId: sid,
        source: "dingtalk",
        title: "钉钉联调",
      });
      setFeedback({ type: "success", text: "已推送模拟入站消息到 Wise 主窗" });
      void message.success("已推送到 Wise");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [debugIngestJson]);

  const handleWisePushConnect = useCallback(async () => {
    const u = pushWsUrl.trim();
    if (!u) {
      message.warning("请填写 WebSocket 地址（wss://…）");
      return;
    }
    setPushBusy(true);
    setFeedback(null);
    try {
      await wisePushStart(u, pushBearerToken.trim() || null);
      setFeedback({ type: "success", text: "已启动云端推送中继连接" });
      void message.success("云端中继已启动");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setPushBusy(false);
    }
  }, [pushBearerToken, pushWsUrl]);

  const handleWisePushStop = useCallback(async () => {
    setPushBusy(true);
    setFeedback(null);
    try {
      await wisePushStop();
      setFeedback({ type: "success", text: "已停止云端推送中继连接" });
      void message.success("云端中继已停止");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setPushBusy(false);
    }
  }, []);

  const handleCopyCommand = useCallback(async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      void message.success(`已复制指令「${cmd}」`);
    } catch {
      void message.error("复制失败");
    }
  }, []);

  const rootClassName = compact
    ? "app-dingtalk-ebot-popover app-dingtalk-ebot-popover--compact"
    : "app-dingtalk-ebot-popover";

  if (!hydrated) {
    return <div className={rootClassName}>加载中…</div>;
  }

  const gatewayJsonSample = `{
  "wiseAutomation": "${WISE_AUTOMATION_MARKER_DINGTALK_V1}",
  "dingTalkUserId": "发送者通讯录 userid",
  "prompt": "发给 Claude Code 的指令",
  "repositoryName": "可选；与侧栏仓库名或目录名匹配"
}`;

  const guideItems = [
    {
      key: "steps",
      label: "分步配置引导（AppKey / AppSecret / robotCode / userid）",
      children: (
        <ol className="app-dingtalk-ebot-popover__steps">
          <li>
            打开{" "}
            <Typography.Link onClick={() => void openExternalUrl(URL_DEV_CONSOLE)}>钉钉开发者后台</Typography.Link>
            ，进入<strong>应用开发 → 企业内部应用</strong>，选择（或新建）你的应用。
          </li>
          <li>
            在应用内打开<strong>应用信息 / 凭证与基础信息</strong>：复制页面上的 <strong>Client ID</strong> 作为本页的{" "}
            <Typography.Text code>AppKey</Typography.Text>，复制 <strong>Client Secret</strong> 作为{" "}
            <Typography.Text code>AppSecret</Typography.Text>（若控制台仍显示「AppKey」字样，以实际字段名为准）。详见{" "}
            <Typography.Link onClick={() => void openExternalUrl(DOC_ACCESS_TOKEN)}>获取 access_token 说明</Typography.Link>。
          </li>
          <li>
            在同一应用内添加<strong>机器人</strong>能力并创建机器人，在机器人信息中复制{" "}
            <Typography.Text code>robotCode</Typography.Text>（机器人编码；与 AgentId、应用 ID 不同）。详见{" "}
            <Typography.Link onClick={() => void openExternalUrl(DOC_ROBOT_OVERVIEW)}>机器人与 robotCode</Typography.Link>
            、
            <Typography.Link onClick={() => void openExternalUrl(DOC_CREATE)}>创建与安装应用机器人</Typography.Link>。
          </li>
          <li>
            接收人需使用钉钉<strong>通讯录中的 userid</strong>：管理员可打开{" "}
            <Typography.Link onClick={() => void openExternalUrl(URL_ADMIN_CONTACT)}>管理后台通讯录</Typography.Link>
            ，点开成员后在详情中查看；也可通过{" "}
            <Typography.Link onClick={() => void openExternalUrl(DOC_QUERY_USER)}>查询用户详情</Typography.Link>{" "}
            等接口解析。勿填手机号、邮箱、<strong>unionId</strong>。
          </li>
          <li>
            使用「人与机器人单聊」发送前，接收人需在钉钉里<strong>先向该机器人发送过至少一条消息</strong>，单聊建立后再用 Wise
            测试发送。
          </li>
        </ol>
      ),
    },
    {
      key: "callback-arch",
      label: "网关与钉钉回调：从钉钉到本机 Wise",
      children: (
        <div className="app-dingtalk-ebot-popover__field-guide">
          <p>
            <strong>1. 钉钉开放平台</strong>：在「企业内部应用」里启用机器人；接收用户消息请用{" "}
            <Typography.Link onClick={() => void openExternalUrl(DOC_DINGTALK_STREAM_PUSH)}>Stream 模式推送服务端（推荐）</Typography.Link>
            或按文档配置 HTTP 回调。服务端须能访问公网（钉钉连的是你部署的域名，<strong>不能</strong>写{" "}
            <Typography.Text code>localhost</Typography.Text>，除非用内网穿透把公网 URL 指到本机）。
          </p>
          <p>
            <strong>2. 你的网关服务</strong>：在 Stream/HTTP 回调里验签后，取出用户发的文本、发送者{" "}
            <Typography.Text code>userid</Typography.Text>（勿用 unionId），拼成与下栏「网关入站」一致的{" "}
            <Typography.Text code>body</Typography.Text> JSON 字符串。事件字段可参考{" "}
            <Typography.Link onClick={() => void openExternalUrl(DOC_ROBOT_RECEIVE_MESSAGE)}>机器人接收消息</Typography.Link>。
          </p>
          <p>
            <strong>3. 送达 Wise 桌面端</strong>：钉钉<strong>不会</strong>直接调本机 HTTP。可选接法：
          </p>
          <ul className="app-dingtalk-ebot-popover__bullet-list">
            <li>
              <strong>内嵌 Stream 网关（个人/小团队）</strong>：Wise 用已保存的 AppKey / AppSecret 主动连钉钉
              Stream，收机器人文本后自动入库并驱动执行（无需公网服务器）。
            </li>
            <li>
              <strong>自建 WebSocket 中继</strong>：钉钉 HTTP/Stream 进你的云网关后，向本机 Wise 的 WS 客户端推送一行 JSON（见「中继」页签）。
            </li>
            <li>
              <strong>联调</strong>：用「联调」页签的模拟入站调用 <Typography.Text code>wise_notification_ingest</Typography.Text> 验证流程。
            </li>
          </ul>
        </div>
      ),
    },
    {
      key: "gateway",
      label: "网关入站：用 JSON 驱动执行并发回钉钉",
      children: (
        <div className="app-dingtalk-ebot-popover__field-guide">
          <p>
            服务端收到钉钉用户消息后，调用 Wise 的{" "}
            <Typography.Text code>wise_notification_ingest</Typography.Text>，将{" "}
            <Typography.Text code>body</Typography.Text> 设为整段 JSON 字符串（示例见下）。桌面端对多条自动化请求<strong>排队串行</strong>处理。
          </p>
          <pre className="app-dingtalk-ebot-popover__json-sample">{gatewayJsonSample}</pre>
          <p>
            省略 <Typography.Text code>repositoryName</Typography.Text> 时，使用侧栏<strong>当前选中仓库</strong>；若当前项目下仅有一个仓库，也会默认该仓库。
          </p>
        </div>
      ),
    },
  ];

  const quickCommandsBlock = (
    <div className="app-dingtalk-ebot-popover__quick-commands">
      <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
        钉钉快捷指令（不触发模型推理，即时响应）
      </Typography.Text>
      <div className="app-dingtalk-ebot-popover__command-list">
        {QUICK_COMMAND_EXAMPLES.map((item) => (
          <div key={item.command} className="app-dingtalk-ebot-popover__command-item">
            <div className="app-dingtalk-ebot-popover__command-meta">
              <Typography.Text code>{item.command}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                {item.desc}
              </Typography.Text>
            </div>
            <Button
              size="small"
              type="text"
              icon={<CopyOutlined />}
              onClick={() => void handleCopyCommand(item.command)}
            >
              复制
            </Button>
          </div>
        ))}
      </div>
    </div>
  );

  const debugBlock = (
    <div className="app-dingtalk-ebot-popover__advanced-block">
      <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
        调试 JSON
      </Typography.Text>
      <Input.TextArea
        size="small"
        rows={compact ? 6 : 8}
        value={debugIngestJson}
        onChange={(e) => setDebugIngestJson(e.target.value)}
        className="app-dingtalk-ebot-popover__debug-json"
      />
      <Button type="primary" size="small" block loading={loading} onClick={() => void handleSimulateGatewayIngest()}>
        推送到 Wise
      </Button>
      <FieldGuide>
        字段合法时主窗会聚焦并执行。<Typography.Text code>dingTalkUserId</Typography.Text> 需要和测试发送的 userid 一致。
      </FieldGuide>
      {feedback ? <Alert type={feedback.type} showIcon message={feedback.text} /> : null}
    </div>
  );

  const pushBlock = (
    <div className="app-dingtalk-ebot-popover__advanced-block">
      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label">WebSocket URL</div>
        <Input
          size="small"
          value={pushWsUrl}
          onChange={(e) => setPushWsUrl(e.target.value)}
          placeholder="wss://你的域名/wise-push?user=…"
        />
      </div>
      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label">Authorization Bearer（可选）</div>
        <Input.Password
          size="small"
          value={pushBearerToken}
          onChange={(e) => setPushBearerToken(e.target.value)}
          placeholder="可为空"
          autoComplete="new-password"
        />
      </div>
      <Space wrap className="app-dingtalk-ebot-popover__actions">
        <Button type="primary" size="small" loading={pushBusy} onClick={() => void handleWisePushConnect()}>
          开始连接
        </Button>
        <Button size="small" loading={pushBusy} onClick={() => void handleWisePushStop()}>
          停止连接
        </Button>
      </Space>
      {feedback ? <Alert type={feedback.type} showIcon message={feedback.text} /> : null}
      <pre className="app-dingtalk-ebot-popover__json-sample">
        {`{"conversationId":"dingtalk-inbound","messageId":"钉钉消息唯一id","body":"{\\"wiseAutomation\\":\\"dingtalk:v1\\",\\"dingTalkUserId\\":\\"userid\\",\\"prompt\\":\\"用户原文\\"}"}`}
      </pre>
    </div>
  );

  const advancedItems = [
    {
      key: "debug",
      label: "联调入站",
      children: debugBlock,
    },
    {
      key: "push",
      label: "云端中继",
      children: pushBlock,
    },
    {
      key: "docs",
      label: "配置文档",
      children: (
        <>
          {quickCommandsBlock}
          <Collapse size="small" bordered={false} className="app-dingtalk-ebot-popover__collapse" items={guideItems} />
        </>
      ),
    },
  ];

  const testSendFields = (
    <>
      <Divider plain style={{ margin: "12px 0 10px", fontSize: 12 }}>
        测试发回钉钉（人与机器人单聊）
      </Divider>

      <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
        接收人 userid
      </Typography.Text>

      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label-row">
          <span className="app-dingtalk-ebot-popover__label">接收人 userid</span>
          <Typography.Link className="app-dingtalk-ebot-popover__label-link" onClick={() => void openExternalUrl(DOC_QUERY_USER)}>
            文档：查询用户
          </Typography.Link>
        </div>
        <Input
          size="small"
          value={testUserId}
          onChange={(e) => setTestUserId(e.target.value)}
          placeholder="通讯录中的 userid（勿填手机号 / unionId）"
        />
        {compact ? null : (
          <FieldGuide>
            若报错 <Typography.Text code>staffId.notExisted</Typography.Text>
            ：请核对 userid 是否属于<strong>当前应用所在企业</strong>，且勿与 unionId 混淆。对方需先在钉钉内向本机器人发过消息以建立单聊。
          </FieldGuide>
        )}
      </div>
      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label">标题</div>
        <Input size="small" value={testTitle} onChange={(e) => setTestTitle(e.target.value)} />
      </div>
      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label">Markdown 正文</div>
        <Input.TextArea size="small" rows={4} value={testText} onChange={(e) => setTestText(e.target.value)} />
      </div>
      <Button size="small" type="primary" ghost loading={loading} block onClick={() => void handleSendTest()}>
        发送测试消息
      </Button>
    </>
  );

  if (compact && initialSection !== "config") {
    if (initialSection === "docs") {
      return (
        <div className={`${rootClassName} app-dingtalk-ebot-popover--docs`}>
          {quickCommandsBlock}
          <Collapse
            size="small"
            bordered={false}
            defaultActiveKey={["steps"]}
            className="app-dingtalk-ebot-popover__collapse"
            items={guideItems}
          />
        </div>
      );
    }
    return (
      <div className={rootClassName}>
        {initialSection === "push" ? (
          <>
            <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
              云端中继
            </Typography.Text>
            {pushBlock}
          </>
        ) : (
          <>
            <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
              联调入站
            </Typography.Text>
            {debugBlock}
          </>
        )}
      </div>
    );
  }

  return (
    <div className={rootClassName}>
      <Typography.Text strong className="app-dingtalk-ebot-popover__section-title">
        凭证与机器人
      </Typography.Text>

      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label-row">
          <span className="app-dingtalk-ebot-popover__label">AppKey</span>
          <Typography.Link className="app-dingtalk-ebot-popover__label-link" onClick={() => void openExternalUrl(DOC_ACCESS_TOKEN)}>
            文档：凭证与 token
          </Typography.Link>
        </div>
        <Input size="small" value={appKey} onChange={(e) => setAppKey(e.target.value)} placeholder="一般为开发者后台「Client ID」" />
        {compact ? null : (
          <FieldGuide>
            路径：<Typography.Text code>开发者后台 → 企业内部应用 → 你的应用 → 应用信息</Typography.Text>。与 AppSecret 成对出现，用于换取
            access_token。
          </FieldGuide>
        )}
      </div>

      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label-row">
          <span className="app-dingtalk-ebot-popover__label">AppSecret</span>
          <Typography.Link className="app-dingtalk-ebot-popover__label-link" onClick={() => void openExternalUrl(URL_DEV_CONSOLE)}>
            打开开发者后台
          </Typography.Link>
        </div>
        <Input.Password
          size="small"
          value={appSecretInput}
          onChange={(e) => setAppSecretInput(e.target.value)}
          placeholder={loadedRef.current?.appSecret ? "留空表示沿用已保存密钥" : "一般为「Client Secret」"}
          autoComplete="new-password"
        />
        {compact ? null : <FieldGuide>与 AppKey 同页展示；勿泄露。保存后本地加密存储于 Wise 数据库（与密钥类设置相同风险等级）。</FieldGuide>}
      </div>

      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label-row">
          <span className="app-dingtalk-ebot-popover__label">robotCode</span>
          <Typography.Link className="app-dingtalk-ebot-popover__label-link" onClick={() => void openExternalUrl(DOC_ROBOT_OVERVIEW)}>
            文档：机器人概览
          </Typography.Link>
        </div>
        <Input size="small" value={robotCode} onChange={(e) => setRobotCode(e.target.value)} placeholder="机器人编码，如 dingxxxx…" />
        {compact ? null : (
          <FieldGuide>
            在应用内启用「机器人」并创建后，在机器人详情中查看 <Typography.Text code>robotCode</Typography.Text>。不是 AgentId、不是应用
            Client ID。
          </FieldGuide>
        )}
      </div>

      <div className="app-dingtalk-ebot-popover__field">
        <div className="app-dingtalk-ebot-popover__label-row">
          <span className="app-dingtalk-ebot-popover__label">默认接收人 userid（可选）</span>
          <Typography.Link className="app-dingtalk-ebot-popover__label-link" onClick={() => void openExternalUrl(URL_ADMIN_CONTACT)}>
            管理后台通讯录
          </Typography.Link>
        </div>
        <Input size="small" value={defaultUserId} onChange={(e) => setDefaultUserId(e.target.value)} placeholder="测试发送时可自动填入下方接收人" />
        {compact ? null : (
          <FieldGuide>
            与下方「测试发送」使用同一套 userid 规则。可留空，测试时再填。
          </FieldGuide>
        )}
      </div>

      <Space wrap className="app-dingtalk-ebot-popover__actions">
        {compact && onSaveAndStart && !streamRunning ? (
          <Button
            type="primary"
            size="small"
            icon={<PoweroffOutlined />}
            loading={loading}
            disabled={!canSave}
            onClick={() => void handleSaveAndStart()}
          >
            保存并启动网关
          </Button>
        ) : null}
        <Button
          type={compact && onSaveAndStart && !streamRunning ? "default" : "primary"}
          size="small"
          loading={loading}
          onClick={() => void handleSave()}
        >
          保存配置
        </Button>
        <Button size="small" loading={loading} onClick={() => void handlePing()}>
          测试连接
        </Button>
        {hasStoredConfig ? (
          <Popconfirm
            title="清空钉钉配置？"
            description="清空后需重新填写 AppKey、AppSecret 与 robotCode。"
            okText="确认清空"
            cancelText="取消"
            onConfirm={() => void handleClear()}
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />} loading={loading}>
              清空配置
            </Button>
          </Popconfirm>
        ) : null}
      </Space>

      {feedback ? <Alert type={feedback.type} showIcon message={feedback.text} /> : null}

      {compact ? (
        <Collapse
          size="small"
          ghost
          className="app-dingtalk-ebot-popover__send-test"
          items={[{ key: "send", label: "发送测试消息", children: testSendFields }]}
        />
      ) : testSendFields}
      {compact ? null : (
        <>
          <Divider plain style={{ margin: "12px 0 4px", fontSize: 12 }}>
            高级联调
          </Divider>
          <Collapse
            size="small"
            bordered={false}
            className="app-dingtalk-ebot-popover__collapse"
            defaultActiveKey={initialSection === "config" ? undefined : [initialSection]}
            items={advancedItems}
          />
        </>
      )}
    </div>
  );
}
