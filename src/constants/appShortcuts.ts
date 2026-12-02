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
    title: "全局（桌面版）",
    rows: [
      {
        keys: "F3",
        description: "桌面截屏后可智能框选、画框、添加箭头或滚动拼接，完成后投递到当前会话输入框（HUD 开着时只进 HUD）。",
      },
      {
        keys: "F4（macOS）",
        description: "框选屏幕中的文字，识别后直接复制到剪贴板。",
      },
      {
        keys: "⌥Z · Alt+Z",
        description: "聚焦当前模式的会话输入框：HUD 开着时只聚焦 HUD，否则置顶主窗口并聚焦输入框。",
      },
      {
        keys: "⌥S · Alt+S",
        description: "置顶主窗口，并打开默认配置弹窗。",
      },
      {
        keys: "⌥K · Alt+K",
        description: "置顶主窗口，并循环切换多屏布局（1→2→4→6→8→1）。",
      },
      {
        keys: "⌥M · Alt+M",
        description: "切换桌面宠物：当前可见则隐藏，当前隐藏则显示（替代右键无响应场景）。",
      },
      {
        keys: "⌥H · Alt+H",
        description: "切换 HUD 模式：主窗口让出桌面，留下置顶胶囊输入条（再按一次展开）。应用未聚焦时也可打开。",
      },
      {
        keys: "⌘⇧G · Ctrl+Shift+G",
        description: "把 HUD 吸到当前指针位置；尚未打开时会先进入 HUD。",
      },
      {
        keys: "可配置",
        description:
          "「默认配置 → 仓库操作快捷键」打开当前选中仓库的终端或编辑器；应用未聚焦时也可触发。",
      },
    ],
  },
  {
    title: "应用内",
    rows: [
      { keys: "⌘⇧K · Ctrl+Shift+K", description: "打开 Wise 能力指挥台：全景查看并一键直达所有工作台、Bot、智能体、工作流、定时任务、远程通道与工具。" },
      { keys: "⌘⇧N · Ctrl+Shift+N", description: "新建 Wise 主窗口。" },
      { keys: "⌘S · Ctrl+S", description: "文件编辑器内保存当前文件。" },
      { keys: "⌘B · Ctrl+B", description: "文件编辑器打开时：切换全屏覆盖当前会话栏（保留左侧边栏与顶栏；焦点不在文件内也生效，Esc 也可退出）。" },
      { keys: "⌘I · Ctrl+I", description: "会话输入框内上传图片或文件。" },
      { keys: "Enter · Shift+Enter · Tab", description: "会话输入框内：Enter 发送或排队，Shift+Enter 换行；支持即时发送的 Codex 会话可用 Tab 立即发送。" },
      { keys: "⌘⇧C · Ctrl+Shift+C", description: "提交当前仓库：复用 Git 草稿，未填写时 AI 生成提交信息；主窗口和 HUD 输入框内也可使用。" },
      { keys: "⌘⇧P · Ctrl+Shift+P", description: "推送当前仓库：有改动时生成提交信息并提交、拉取、推送，保留推送前审查；主窗口和 HUD 输入框内也可使用。" },
      { keys: "⌘⇧U · Ctrl+Shift+U", description: "拉取当前仓库的远程更新；主窗口和 HUD 输入框内也可使用。" },
      { keys: "⌘⇧R · Ctrl+Shift+R", description: "打开当前仓库的代码审查；HUD 内触发时会回到主窗口打开审查抽屉。" },
      { keys: "↑ / ↓", description: "会话输入框中：↑ 在空输入时恢复上一条消息，↓ 清空当前输入；补全菜单打开时优先操作菜单。" },
      { keys: "⌥↑ / ↓ · Alt+↑ / ↓", description: "按侧栏顺序切换当前仓库的会话。" },
      { keys: "⌥⇧↑ / ↓ · Alt+Shift+↑ / ↓", description: "切换正在运行的会话。" },
      {
        keys: "⌥⇧K · Alt+Shift+K",
        description: "主窗口内关闭多屏（回到单屏）；与 ⌥K 区分，按住 Shift 时不会切换多屏。",
      },
      {
        keys: "⌥F · Alt+F",
        description: "打开或关闭独立浮窗会话（可自由拖动与缩放，不影响当前主工作区会话；浮窗打开时也可用 ⌘W / Ctrl+W 关闭）。",
      },
      {
        keys: "⌘N · Ctrl+N",
        description: "为当前仓库新建一个对话会话；主窗口和 HUD 模式下均可使用。",
      },
      {
        keys: "⌘Enter · Ctrl+Enter",
        description: "来回切换当前窗口全屏展示。Git 提交信息框、助手输入框等局部 ⌘Enter 场景仍优先执行提交/发送。",
      },
      {
        keys: "⌘⇧A · Ctrl+Shift+A（输入框外也可 ⌘A）",
        description: "弹出「新增需求」弹窗（不切换需求 tab）；⌘⇧A 在输入框内同样可用。",
      },
      {
        keys: "⌘⇧T · Ctrl+Shift+T",
        description: "弹出「新增待办」弹窗（不切换待办 tab）；输入框内同样可用。",
      },
      {
        keys: "Esc",
        description: "焦点在会话输入框内且无 @ / 补全菜单时：撤销上一步编辑（与 Ctrl+Z 同一栈）。",
      },
      {
        keys: "⌃` · Ctrl+`",
        description: "打开或关闭终端面板（反引号键，数字 1 左侧；须用 Control，不是 ⌘）。",
      },
      {
        keys: "⌃Tab / ⌃⇧Tab · ⌥` / ⌥⇧`",
        description:
          "一键循环切换顶栏中栏 tab（消息 → 文件 → 需求 → 快捷操作 → 待办 → 终端，按当前可见项循环；加 Shift 反向）。浏览器内 ⌃Tab 被浏览器占用，请用 ⌥`。",
      },
      {
        keys: "⌥R · Alt+R",
        description: "打开或关闭需求中栏面板（与侧栏「工作区」标题旁需求按钮一致）。",
      },
      {
        keys: "⌥Q · Alt+Q",
        description: "打开或关闭快捷操作中栏面板（与侧栏「工作区」标题旁快捷操作按钮一致）。",
      },
      {
        keys: "⌥L · Alt+L",
        description:
          "焦点在文件编辑器面板内时：在文件树中定位当前打开的文件（与顶栏瞄准按钮一致）。",
      },
      {
        keys: "⌘W · Ctrl+W",
        description:
          "焦点在终端面板内时：关闭当前终端标签；仅剩一个时同时关闭面板。焦点在文件编辑器内时：关闭当前文件标签。需求面板打开且未在编辑弹窗时：关闭需求面板。快捷操作面板打开且未在编辑弹窗时：关闭快捷操作面板。",
      },
      {
        keys: "⌘J · Ctrl+J",
        description: "Wise 主窗口聚焦时打开全局搜索（文件名模式）。",
      },
      {
        keys: "⌘K · Ctrl+K",
        description: "Wise 主窗口聚焦时打开全局搜索（文件内容模式）。",
      },
      {
        keys: "⌘⇧M · Ctrl+Shift+M",
        description: "显示 Wise 浮窗助手。",
      },
      {
        keys: "⌘R · Ctrl+R",
        description: "重新加载应用界面。",
      },
      {
        keys: "可配置",
        description:
          "主会话输入框聚焦时：「默认配置 → @ 快捷键」插入 @ 提及；「会话常用语」配置正文与组合键，按钮或快捷键直接发送。",
      },
    ],
  },
];
