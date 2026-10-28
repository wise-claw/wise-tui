# 智能体群组与保活工作范围

## 使用方式

1. 在 Hub 或配置中心「协作智能体」中，从模板创建智能体，配置身份、工作规则、引擎、模型、MCP 和技能，并发布一个配置版本。
2. 创建群组，选择共同工作范围和已发布的智能体。单成员也可形成独立保活实例，无需先做旧式仓库绑定。建群时自动探测本机 Claude 适配能力。
3. 可在群组设置中配置或更新共享规则、技能、MCP 和自动协作次数上限。点击成员可编辑其定义，在「工作范围」与「生效配置」中查看群组范围，不会误提示必须再绑定一个仓库。
4. 发送问题或 @成员。可选择「执行协作」或「并行讨论」，支持 Ctrl / ⌘ + Enter；无 @的用户消息唤醒全体。未知 @不会自动变成群发，错误会保留在输入框旁，草稿不会丢失。代码块、行内代码中的 @不作为接收者。
5. 群内可查看处理状态、待办、失败原因和执行会话。失败可人工重试或取消；暂停保留待办，恢复继续；归档停止待办并保留历史。历史消息可向前分页加载。

Wise 运行且自动化未暂停时，成员持续等待消息。有消息才启动真实引擎会话，空闲时不空转进程。当前群组工作范围是一个已有项目中的仓库；跨仓库需求仍使用现有多仓库协作能力。真实模型验收覆盖 Claude Code。当前群组的显式 MCP bundle 挂载仅由 Claude 适配器提供；其他适配器需要这些 MCP 时会明确阻塞，即使 best_effort 也不会悄悄丢弃所选能力。其余能力受既有能力矩阵约束，未验证的隔离能力会阻塞严格运行或显示限制，不能将其视为已实测。

## 定义、实例与能力

智能体定义沿用现有 profile、模板来源和不可变发布版本。每个 `(groupId, agentId)` 对应持久的 `instanceId`，加入群组不改变已有仓库绑定或全局启用状态。未发布、已停用或归档的定义不能加入；停用后既有群内执行也会停止。

执行合并智能体自身能力、群组共享能力及已有仓库专用配置；禁用项优先，范围能力不会扩散到其他群或普通执行。启动配置带有发布版本、实例身份及范围版本；成员移出再加入获得新实例，旧任务不会重新获得权限。共享配置修改会停止旧尝试，待办使用新配置继续。配置采用版本冲突检测，避免静默覆盖并行修改。

MCP 启动配置从 neutral MCP Hub 的真实 transport、既有引擎配置或显式配置文件解析。Hub 服务支持按 ID 选择，停用和同名歧义会明确报错；额外配置文件只加载选定服务。缺少所选 MCP 或物化失败时不继续启动缺能力的会话。配置文件使用受限权限保存，凭据不返回到群消息或 UI。

群消息任务未声明交付包时使用 `result`，在摘要中记录产物路径和验证结果。运行时的群组约定兼容旧模板中「必须发布交付包」的规则，避免智能体反复发布不存在的输出；原有需求任务的正式交付能力继续保留。

## 消息和调度

- 消息与任务在一个 SQLite 事务中写入。建群和发送支持 requestId 去重，重复请求不会再次唤醒；请求内容改变但重用 ID 会报错，成员改名不会使原消息重复发送。
- 当前成员可共享消息和成员目录。上下文包含最近 100 条共享消息；`group-context`、`group-messages` 可刷新；`group-send` 从认证尝试推导发送者、群组、实例和因果链，不能通过请求体伪造身份或跨群发送。
- `@姓名`、`@agentId`、显式 mentions、@所有人 / @all 均可接收。中文「请@成员：…」也可识别；无 @的智能体发言与结果摘要只共享，不自动引发回复。
- 同一成员串行工作。默认的成员间 @发起并行讨论，不领取工作区写租约，并禁用原生写文件工具与交付/服务登记命令。讨论可越过尚未获得写租约的待办，避免协调者持写租约时无法找同伴分析。
- 明确委派写入时使用 `mode=execute`，继续沿用工作区独占写租约。工具响应和群组指令要求发送者先提交结果、结束本轮释放写租约，再等待写协作，避免占着写租约互等。
- 群组最多 32 位成员，自动 @链最多 12 层；每轮自动唤醒总数默认 32，可调至 128，防止扇出绕过深度限制。每个任务沿用成员发布配置的执行尝试预算。
- 普通失败按预算重试；连续失败后由用户决定。报告 blocked 的群任务会等待补充或人工重试，不会每隔几秒自行重开；新用户消息可继续唤醒成员。
- 执行复用原有租约、fencing、检查点和主窗口执行桥。桥等待会话恢复和调度设置加载，恢复时查询宿主进程，不能把暂时 idle 的 UI 当作进程已结束。临时会话 ID 转原生 ID 时，同时迁移身份配置和持久尝试引用。
- 很快完成的会话使用启动状态和回合完成时间结算，不会因错过两次轮询之间的 running 状态而超时重复执行。
- UI 分别保留各群草稿和错误；旧群迟到响应不会覆盖当前群。新消息按向前游标逐页补齐，突发超过一页也不丢消息；用户翻阅历史时保持位置，停在最新消息时跟随更新。

## 数据兼容

`055_agent_groups.sql` 新增群组、成员和消息；`056_agent_groups_runtime.sql` 增加范围版本、历史身份、归档状态与持久投递索引，并为已有群消息回填发送者和实例投递。内部继续复用 `collab_requirements`、`collab_tasks`、`collab_attempts` 及写租约。

内部群组调度容器不出现在普通需求列表。归档、移出成员不会改写已经成功的任务历史；所有旧命令、渠道、集成和需求/交付路径保留。

## 验证与复现

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib collaboration:: --quiet
cargo test --manifest-path src-tauri/Cargo.toml --lib wise_db::tests --quiet
bun test ./src/services/collaboration ./src/stores/collabSessionSpawnStore.test.ts ./src/components/CockpitSurface/AssistantHub.test.tsx ./src/hooks/useCollaborationExecutionBridge.test.tsx ./src/components/Collaboration/groups/useGroupHistory.test.tsx
bun run build
```

真实模型验收（显式调用本机已配置的模型）：

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib collaboration::tests::transport_tests::group_real_models -- --ignored --nocapture
```

该测试启动两个独立 Claude CLI 会话，使用真实 shell → HTTP → 尝试认证 → 生产协作命令 → SQLite 调度。第一位实际读取共享技能中的随机标记，并调用 neutral MCP Hub 中按服务 ID 配置的 stdio MCP 获取另一个随机标记，再 @第二位；第二位提交包含两个标记的核验结果。测试同时保留旧模板的强制交付包约定，验证群消息交付规则能够兼容它。两个标记不写进用户问题，不能靠复述提示词通过。生成 `/tmp/wise-groups-live-report.json`。

原生后端页面验收：

```sh
bun run dev
cargo test --manifest-path src-tauri/Cargo.toml --lib collaboration::tests::transport_tests::group_native_browser_fixture -- --ignored --nocapture
```

从 `/tmp/wise-groups-browser.json` 读取当前 URL，再用 wise-browse 打开。`scripts/acceptance/agent-groups.html` 只将 IPC 传输转到本机测试 HTTP 端点；群组数据、配置、重试、分页、暂停、归档均使用生产 Rust 函数和临时 SQLite，未修改用户的真实数据库。该页面不是 Tauri WebView 实机自动化的替代证明。测试服务会自动结束，也可写入配置中指定的 stopFile 提前结束。

本轮记录：

- Rust 协作常规测试 72 通过，数据库/迁移测试 10 通过；真实模型验收另外通过。两个显式验收入口在常规测试中忽略。
- 前端组合测试 48 通过，覆盖原生 ID 迁移、MCP 失败不启动、未知引擎不降级、快速回合仅执行一次、迟到响应隔离及大量消息补页。
- 应用类型检查、生产打包及启动资源检查通过。独立 `tsc -b` 的既有 Vite 配置类型问题没有混入本功能修改。
- 原生后端页面通过失败重试、早期历史、共享规则保存、定向发送、未知 @保留草稿且不群发、暂停恢复和归档保留 60 条消息的验收。
- 模型报告：`/tmp/wise-groups-live-report.json`；页面报告：`/tmp/wise-groups-native-ui-report.json`。
- 截图：`/tmp/wise-groups-final-mobile.png`（390×844）、`/tmp/wise-groups-final-desktop.png`（1280×900）。
