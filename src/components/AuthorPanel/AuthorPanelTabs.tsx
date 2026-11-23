import {
  ApartmentOutlined,
  ApiOutlined,
  CompassOutlined,
  AppstoreAddOutlined,
  AppstoreOutlined,
  AuditOutlined,
  BranchesOutlined,
  BugOutlined,
  FieldTimeOutlined,
  FileSearchOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  InboxOutlined,
  SlidersOutlined,
  SafetyCertificateOutlined,
  DeleteOutlined,
  BlockOutlined,
  CodeOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  UserOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";
import type { AuthorPane } from "../../types/viewMode";
import { IconClaudeSandboxHelp } from "../icons/IconClaudeSandboxHelp";
import { IconKeyboardShortcuts } from "../icons/IconKeyboardShortcuts";

export interface AuthorTabDefinition {
  key: AuthorPane;
  label: string;
  description: string;
  icon: ReactNode;
}

export const AUTHOR_TAB_STORAGE_KEY = "wise.author.lastPane";

export const AUTHOR_TAB_GROUPS: Array<{ title: string; items: AuthorTabDefinition[] }> = [
  {
    title: "能力",
    items: [
      { key: "assistants", label: "快捷操作", description: "任务入口、模型和系统提示词", icon: <UserOutlined /> },
      { key: "engine-registry", label: "执行环境", description: "本机 CLI 与 Agent 运行入口", icon: <ThunderboltOutlined /> },
      { key: "agents", label: "终端", description: "配置执行环境、默认指令和仓库关联", icon: <CodeOutlined /> },
      { key: "skills", label: "技能", description: "浏览和管理技能、来源与扩展", icon: <ToolOutlined /> },
      { key: "mcp", label: "MCP 工具", description: "管理本地及远程 MCP 服务和工具", icon: <ApiOutlined /> },
      { key: "claude-plugins", label: "插件", description: "浏览和安装 Claude 插件市场中的插件", icon: <BlockOutlined /> },
      { key: "extensions", label: "扩展市场", description: "浏览本地扩展、远程索引和贡献能力", icon: <AppstoreAddOutlined /> },
      { key: "my-extensions", label: "我的扩展", description: "查看全局或仓库级 MCP、技能、插件、钩子与脚本", icon: <AppstoreOutlined /> },
      {
        key: "agents-explorer",
        label: "智能体",
        description: "统一管理全局和仓库智能体",
        icon: <CompassOutlined />,
      },
    ],
  },
  {
    title: "自动化",
    items: [
      { key: "worktree-inbox", label: "并行与验收", description: "多路隔离 Worktree 并行派发与异步验收收件箱", icon: <InboxOutlined /> },
      { key: "incident-pipeline", label: "感知修复闭环", description: "串联异常感知、Worktree 修复与硬验证回归全链路", icon: <BugOutlined /> },
      { key: "automation", label: "定时自动化", description: "Cron、Mission 和会话续跑", icon: <FieldTimeOutlined /> },
      { key: "workflows", label: "工作流", description: "阶段派发、验收和工作流画布", icon: <BranchesOutlined /> },
      { key: "hooks", label: "钩子", description: "管理工具链事件触发与自动化", icon: <ApartmentOutlined /> },
    ],
  },
  {
    title: "通道",
    items: [
      { key: "channels", label: "远程入口", description: "通知、回执与远程控制", icon: <GatewayOutlined /> },
    ],
  },
  {
    title: "运行",
    items: [
      {
        key: "defaults",
        label: "默认配置",
        description: "主会话连接方式、运行项、右侧面板与顶栏工具显示",
        icon: <SlidersOutlined />,
      },
      {
        key: "code-review",
        label: "代码审查",
        description: "推送前门闸、默认范围、结果复用与过期标注策略",
        icon: <AuditOutlined />,
      },
      { key: "shortcuts", label: "快捷键", description: "桌面操作和窗口控制", icon: <IconKeyboardShortcuts /> },
      {
        key: "data-cleanup",
        label: "数据清理",
        description: "清理 ~/.wise 图片缓存、PRD 快照与子进程配置",
        icon: <DeleteOutlined />,
      },
    ],
  },
];

export const AUTHOR_TABS: AuthorTabDefinition[] = [
  // 旧入口保留路由兼容，内容指向统一智能体管理。
  { key: "collab-agents", label: "智能体", description: "统一管理全局和仓库智能体", icon: <CompassOutlined /> },
  // 保留直达路由，已有集成仍可打开这些页面。
  {
    key: "auto-approve",
    label: "自动批准",
    description: "全局或按仓库设置 Permission / 提问的自动通过策略",
    icon: <SafetyCertificateOutlined />,
  },
  { key: "sandbox", label: "沙箱", description: "权限、隔离和运行说明", icon: <IconClaudeSandboxHelp /> },
  // 「工作区」已从导航分组中移除，但保留为可路由 AuthorPane，
  // 以兼容深链跳转、isAuthorPane 校验与 AuthorPanel 路由分支。
  {
    key: "workspaces",
    label: "工作区",
    description: "规范库、工作流图、运行证据与 Trellis 状态",
    icon: <FolderOpenOutlined />,
  },
  // 保留旧路由的类型兼容，不再作为配置中心导航入口。
  {
    key: "artifacts",
    label: "产物检查台",
    description: "按仓库浏览 Markdown、Diff、图片、文档与代码",
    icon: <FileSearchOutlined />,
  },
  ...AUTHOR_TAB_GROUPS.flatMap((group) => group.items),
];

export function isAuthorPane(value: string): value is AuthorPane {
  return AUTHOR_TABS.some((item) => item.key === value);
}

export type { AuthorPane };
