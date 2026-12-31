export interface AppShortcutRow {
  keys: string;
  description: string;
}

export interface AppShortcutGroup {
  title: string;
  rows: AppShortcutRow[];
}

/** 与 Tauri `global_shortcut`、主窗 `keydown` 捕获逻辑保持一致，供快捷键说明 Popover 使用。 */
export const APP_SHORTCUT_GROUPS: AppShortcutGroup[] = [
  {
    title: "全局",
    rows: [
      { keys: "F3", description: "截屏并投递到当前会话" },
      { keys: "⌥Z · Alt+Z", description: "聚焦会话输入框" },
      { keys: "⌥H · Alt+H", description: "切换 HUD 模式" },
      { keys: "⌘⇧G · Ctrl+Shift+G", description: "将 HUD 吸附到光标位置" },
      { keys: "⌥K · Alt+K", description: "循环切换多屏布局" },
      { keys: "⌥S · Alt+S", description: "打开默认配置" },
      { keys: "⌥M · Alt+M", description: "显示 / 隐藏桌面宠物" },
    ],
  },
  {
    title: "会话与窗口",
    rows: [
      { keys: "⌘⇧K · Ctrl+Shift+K", description: "打开能力指挥台" },
      { keys: "⌘N · Ctrl+N", description: "新建会话" },
      { keys: "⌘⇧N · Ctrl+Shift+N", description: "新建主窗口" },
      { keys: "⌥F · Alt+F", description: "开关独立浮窗会话" },
      { keys: "⌘⇧M · Ctrl+Shift+M", description: "显示浮窗助手" },
      { keys: "⌥↑ / ↓ · Alt+↑ / ↓", description: "切换当前仓库会话" },
      { keys: "⌥⇧↑ / ↓ · Alt+Shift+↑ / ↓", description: "切换运行中会话" },
      { keys: "⌥⇧K · Alt+Shift+K", description: "退出多屏，回到单屏" },
      { keys: "⌘Enter · Ctrl+Enter", description: "切换窗口全屏" },
      { keys: "⌘⇧8 · Ctrl+Shift+8", description: "平铺排列多个小屏窗口" },
      { keys: "⌘⇧9 · Ctrl+Shift+9", description: "切换小屏模式" },
      { keys: "⌘⇧0 · Ctrl+Shift+0", description: "恢复窗口原始大小" },
      { keys: "⌘R · Ctrl+R", description: "重新加载界面" },
    ],
  },
  {
    title: "搜索与面板",
    rows: [
      { keys: "⌘J · Ctrl+J", description: "搜索文件名" },
      { keys: "⌘K · Ctrl+K", description: "搜索文件内容" },
      { keys: "⌘E · Ctrl+E", description: "展开 / 收起文件树" },
      { keys: "⌥B · Alt+B", description: "展开 / 收起左侧边栏" },
      { keys: "⌥A · Alt+A", description: "展开运行中会话所在仓库并收起其他" },
      { keys: "⌘B · Ctrl+B", description: "切换文件编辑器全屏" },
      { keys: "⌥L · Alt+L", description: "文件树中定位当前文件" },
      { keys: "⌃` · Ctrl+`", description: "开关终端面板" },
      { keys: "⌃Tab · ⌥`", description: "循环切换中栏标签页" },
      { keys: "⌥R / Q · Alt+R / Q", description: "开关需求 / 快捷操作面板" },
      { keys: "⌘⇧A / T · Ctrl+Shift+A / T", description: "新增需求 / 新增待办" },
      { keys: "⌥W · Alt+W", description: "打开网页（新标签页）" },
      { keys: "⌘W · Ctrl+W", description: "关闭当前标签页或面板" },
    ],
  },
  {
    title: "输入与 Git",
    rows: [
      { keys: "Enter / Shift+Enter", description: "发送 / 换行（Tab 即时发送）" },
      { keys: "⌘I · Ctrl+I", description: "上传图片或文件" },
      { keys: "↑ / ↓", description: "恢复上条消息 / 清空输入" },
      { keys: "Esc", description: "输入框内撤销编辑" },
      { keys: "⌘S · Ctrl+S", description: "保存当前文件" },
      { keys: "⌘G · Ctrl+G", description: "打开 / 收起 Git 弹窗" },
      { keys: "⌘⇧C · Ctrl+Shift+C", description: "Git 提交当前仓库" },
      { keys: "⌘⇧P · Ctrl+Shift+P", description: "Git 提交并推送" },
      { keys: "⌘⇧U · Ctrl+Shift+U", description: "Git 拉取远程更新" },
      { keys: "⌘⇧R · Ctrl+Shift+R", description: "打开代码审查" },
    ],
  },
];
