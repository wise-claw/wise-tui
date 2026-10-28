# Stagehand 浏览器运行时更新

浏览器设置 → 高级设置提供「自动更新运行时」（默认开启，修改后保存）和「立即更新」。也可在终端运行 `wise browse update` / `wise-browse update`。

自动更新在新的运行时进程首次加载 SDK 前触发，每 24 小时最多尝试一次。持续运行的浏览器不会被中断，也不会在进程内热替换 SDK；停止浏览器后下次启动时再检查。自动更新失败保持安静，使用原有依赖继续启动，下一周期重试；手动更新失败会显示错误。启动时自动更新最多等待约 105 秒（安装 90 秒、导入验证 15 秒）。

更新只作用于 Wise 安装的 `~/.wise/stagehand-cli` 用户运行时，不修改仓库和应用内置资源。依照随应用发布的 package.json 范围更新 Stagehand 和 Zod，不自动跨 Stagehand 主版本。npm 遵循依赖版本范围：[npm update 文档](https://docs.npmjs.com/cli/update.html/)。Bun 使用 `bun update`，不传 `--latest`。

安装先在独立临时目录完成并验证 SDK/Zod 可以导入，成功后替换 node_modules。安装或验证失败不替换原有依赖。跨进程锁和 SDK 使用登记阻止更新覆盖正在使用的运行时；手动更新遇到占用时应先停止浏览器。SDK 登记保留到进程退出，下次启动会清理退出进程的登记。

开关保存在 `~/.wise/stagehand-automation/config.json` 的 `autoUpdate`，缺省视为开启。最近尝试时间、版本及后台错误记录在 `~/.wise/stagehand-cli/update-state.json`。手动更新不受自动开关和 24 小时间隔限制。

## 开发验收

`bun test src/services/wiseBrowseUpdate.test.ts src/hooks/useStagehandBrowse.test.tsx` 覆盖调度、开关保存、占用保护、错误和安装替换逻辑。启动 Vite 后访问 `/scripts/acceptance/browser-runtime.html` 可验证真实设置组件的开关、保存、手动更新和运行中禁用；此页面使用 IPC 夹具，不执行真实包下载。
