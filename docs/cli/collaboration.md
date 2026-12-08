# 群组与智能体 CLI

Wise 运行时会安装和更新 `~/.wise/collab/bin/wise-collab`。管理命令不依赖正在执行的任务；原有 `--attempt` 任务命令继续可用。更新后需启动新版本的 Wise，使本机管理服务和 CLI 一起更新。

```sh
CLI="$HOME/.wise/collab/bin/wise-collab"
"$CLI" help
"$CLI" agent list
"$CLI" group list
"$CLI" repository list
"$CLI" project list
```

所有参数均为 JSON 对象。支持直接传入 JSON、`-` 读取 stdin、`@文件` 读取 UTF-8 JSON 文件。ID 从 list/get 返回值读取，示例中的 `AGENT_ID`、`GROUP_ID`、`PROJECT_ID` 和仓库 ID 需替换为实际值。

```sh
"$CLI" agent config set @agent-config.json
cat agent-config.json | "$CLI" agent config set -
```

成功输出 `{"ok":true,"data":...}`；请求失败输出 `{"ok":false,"error":{"code":...,"message":...}}` 并返回非零退出码。网络异常写入 stderr。`agent check` 的业务检查结论在 `.data.passed`，命令成功不代表配置检查通过。

## 创建并配置智能体

`agent create` 支持顶层 `scope` 覆盖 `config.scope`：`global`（全局智能体，无需仓库，在独立目录工作）或 `repository`（仓库协作，需再 `agent bind`）。加 `activate: true` 可一步完成「创建 → 发布 → 检查 → 启用」；检查未通过时不启用，返回 `INVALID_STATE`，「details」里带 `agentId`、`revision` 和完整检查报告，修复后用 `agent check` 复查、`agent enable` 启用。

```sh
# 全局智能体：只写配置，后续按需发布/检查/启用
"$CLI" agent create '{"name":"交付官","description":"负责交付验收","scope":"global","config":{"engineId":"claude","runPolicy":{"isolation":"best_effort"}}}'

# 全局智能体：一步到可用（脚本、CI、智能体自建）
"$CLI" agent create '{"name":"交付官","description":"负责交付验收","scope":"global","activate":true,"note":"初始配置","config":{"runPolicy":{"isolation":"best_effort"}}}'
```

`~/.wise/bin/wise` 可直接转发：`wise agent create '{...}'`、`wise group list`、`wise catalog skills list`，等价于 `wise-collab` 的对应子命令（需要先启动过一次 Wise 以生成脚本）。


```sh
"$CLI" agent create '{"name":"研发伙伴","description":"实现需求并验证","config":{"engineId":"codex","model":"YOUR_MODEL_ID","runPolicy":{"isolation":"best_effort"}}}'
"$CLI" agent bind '{"agentId":"AGENT_ID","projectId":"PROJECT_ID","repositoryId":1,"responsibility":"研发与验证","accessScope":"read_write","isDefault":true}'
"$CLI" agent config get '{"agentId":"AGENT_ID"}'
"$CLI" agent config set '{"agentId":"AGENT_ID","patch":{"soulMd":"你是研发伙伴","agentsMd":"修改后运行必要验证","model":"YOUR_MODEL_ID","memoryPolicy":{"enabled":true,"maxItems":30}}}'
```

`config set` 对智能体草稿深度合并，不会因只修改模型而清空身份、Skill、MCP 或运行策略。对象递归合并，数组整体替换；未知字段会报错。完整配置结构由 `config get` 返回。

配置修改先写草稿，按以下顺序发布、检查、启用：

```sh
"$CLI" agent publish '{"agentId":"AGENT_ID","note":"更新技能与工具"}'
"$CLI" agent check '{"agentId":"AGENT_ID"}'
"$CLI" agent enable '{"agentId":"AGENT_ID"}'
"$CLI" agent effective '{"agentId":"AGENT_ID","projectId":"PROJECT_ID","repositoryId":1}'
```

检查针对已发布版本；启用操作会拒绝未通过检查的版本。实际可用能力由执行环境、仓库授权及 Skill/MCP 来源共同决定。`best_effort` 是明确允许能力降级的运行策略；需要严格隔离时设置 `strict` 并按检查报告修复阻塞项。

## Skill：发现、安装、绑定与移除

```sh
"$CLI" catalog skills list
"$CLI" catalog skills scan '{"path":"/absolute/path/to/skills"}'
"$CLI" catalog skills paths add '{"path":"/absolute/path/to/skills"}'
"$CLI" catalog skills read '{"id":"review","sourcePath":"/absolute/path/to/skills/review"}'
"$CLI" catalog skills import '{"sourcePath":"/absolute/path/to/skills/review"}'
"$CLI" agent skills add '{"agentId":"AGENT_ID","binding":{"id":"review","label":"代码审查","sourcePath":"/absolute/path/to/skills/review/SKILL.md","required":true,"repositoryIds":[],"params":{}}}'
"$CLI" agent skills list '{"agentId":"AGENT_ID"}'
"$CLI" agent skills remove '{"agentId":"AGENT_ID","id":"review"}'
```

`catalog skills list` 返回发现的 `roots` 和带 SKILL.md 的 `skills`。`import` 复制导入 Wise 技能目录，`link` 建立导入链接，`export` 导出链接，`delete` 删除 Wise 已导入技能；这些操作复用 Hub 的路径检查。绑定现有 Skill 不要求复制导入。

批量设置用 `set`，清空绑定传空数组：

```sh
"$CLI" agent skills set '{"agentId":"AGENT_ID","bindings":[{"id":"review","sourcePath":"/absolute/path/to/review/SKILL.md","required":true}]}'
"$CLI" agent skills set '{"agentId":"AGENT_ID","bindings":[]}'
```

`add` 按 ID 新增或替换一项；`set` 替换该类绑定列表。智能体 Skill 绑定修改后需重新发布。

## MCP：管理 Hub 服务并配置智能体

先创建或复用中立 MCP Hub 服务，再引用返回的服务 `id`：

```sh
"$CLI" catalog mcp save '{"name":"文档服务","enabled":true,"transport":{"type":"stdio","command":"node","args":["/absolute/path/docs-server.mjs"],"env":{}}}'
"$CLI" catalog mcp list
"$CLI" catalog mcp test '{"serverId":"MCP_SERVER_ID"}'
"$CLI" agent mcp add '{"agentId":"AGENT_ID","binding":{"serverId":"MCP_SERVER_ID","label":"文档服务","tools":["search","read"],"required":true}}'
"$CLI" agent mcp list '{"agentId":"AGENT_ID"}'
"$CLI" agent mcp remove '{"agentId":"AGENT_ID","serverId":"MCP_SERVER_ID"}'
```

`tools:[]` 表示该服务暴露的全部工具。`sourcePath` 可引用已有 MCP JSON 配置文件；`serverId` 必须指向该文件中的服务键，运行时只选取该服务。也支持 `credentialRef`。

```sh
"$CLI" agent mcp set '{"agentId":"AGENT_ID","bindings":[{"serverId":"docs","sourcePath":"/absolute/path/mcp.json","tools":["search"]}]}'
"$CLI" catalog mcp save '{"name":"远程文档","transport":{"type":"streamable_http","url":"https://example.com/mcp","headers":{}}}'
```

Hub `save` 以 `name + source` 更新已有服务，保持其 ID；`source` 默认 `user`。支持 `stdio`、`sse`、`http`、`streamable_http`。停用服务时以相同 name/source 和完整 transport 保存 `enabled:false`。`catalog mcp delete` 删除 Hub 服务，`agent mcp remove` 只改智能体绑定。

## 群组、共享配置和成员

```sh
"$CLI" group create '{"name":"产品研发群","projectId":"PROJECT_ID","repositoryId":1,"agentIds":["AGENT_ID"],"requestId":"create-product-group"}'
"$CLI" group get '{"groupId":"GROUP_ID"}'
"$CLI" group members add '{"groupId":"GROUP_ID","agentId":"SECOND_AGENT_ID"}'
"$CLI" group members list '{"groupId":"GROUP_ID"}'
"$CLI" group config set '{"groupId":"GROUP_ID","patch":{"agentsMd":"协作完成后给出验证结果"}}'
"$CLI" group skills add '{"groupId":"GROUP_ID","binding":{"id":"shared-review","sourcePath":"/absolute/path/review/SKILL.md","required":true}}'
"$CLI" group mcp add '{"groupId":"GROUP_ID","binding":{"serverId":"MCP_SERVER_ID","tools":["search"]}}'
"$CLI" agent effective '{"agentId":"AGENT_ID","groupId":"GROUP_ID"}'
```

群级 Skill、MCP 同样支持 `list/set/add/remove`。群配置作用于该群的共同工作范围，保留成员自身已发布配置。群内 `remove` 同时禁用同 ID 的继承项；`add` 会解除该 ID 的群级禁用。`config get` 可查看 `skillsEnable/skillsDisable/mcpsEnable/mcpsDisable`。共享配置更新复用现有 scopeVersion 和运行撤销机制。

如果仓库还没有项目，可先使用以下前置命令：

```sh
"$CLI" project create '{"name":"研发工作区","rootPath":"/absolute/path/repo"}'
"$CLI" project attach '{"projectId":"PROJECT_ID","repositoryId":1}'
```

发送、查看记录和控制任务：

```sh
"$CLI" group send '{"groupId":"GROUP_ID","requestId":"message-unique-001","content":"请检查这个问题","mentions":["AGENT_ID"],"mode":"discuss"}'
"$CLI" group messages list '{"groupId":"GROUP_ID","limit":50}'
"$CLI" group task retry '{"groupId":"GROUP_ID","taskId":"TASK_ID"}'
"$CLI" group task cancel '{"groupId":"GROUP_ID","taskId":"TASK_ID"}'
"$CLI" group pause '{"groupId":"GROUP_ID"}'
"$CLI" group resume '{"groupId":"GROUP_ID"}'
"$CLI" group members remove '{"groupId":"GROUP_ID","agentId":"AGENT_ID"}'
"$CLI" group archive '{"groupId":"GROUP_ID"}'
```

`mentions` 使用智能体 ID，空数组是发给全体；`mode` 可为 `execute` 或只读讨论 `discuss`。消息 `requestId` 用于幂等重试，同一 requestId 不能对应不同内容。归档保留消息和执行历史；`group list '{"includeArchived":true}'` 可查看归档群。

## 在 Wise 内置浏览器打开与自动刷新网页

`~/.wise/bin/wise` 顶层命令把 URL 直接送进 Wise 主窗口的**内置浏览器（网页标签页）**，并支持即时刷新与定时自动刷新。会话里的智能体执行一条命令即可把页面展示或刷新给用户，不需要拼 JSON，也不需要知道端口与凭据。

```sh
wise open https://example.com
wise web open https://example.com        # 等价写法
wise open localhost:5173                 # 本地开发服务
wise open localhost:5173 --reload --interval 5  # 打开/聚焦并刷新，同时每 5 秒自动刷新
wise open example.com                    # 裸域名自动补 https
wise open 谷歌官网                        # 无主机特征的输入转搜索
wise open about:blank                    # 新标签页

wise reload                              # 刷新当前活跃的内置浏览器页面（默认不抢焦点）
wise refresh                             # 等价别名（也支持 wise web reload）
wise reload localhost:5173               # 刷新指定 URL 的页面（未打开时自动打开）
wise reload --all                        # 刷新全部已打开的内置浏览器标签页
wise reload --interval 10                # 立即刷新并开启每 10 秒自动刷新
wise reload --off                        # 关闭自动刷新
```

底层管理命令供脚本 / 程序调用，与上面的入口完全等价：

```sh
"$CLI" ui open-web '{"url":"https://example.com","focus":true,"reload":false,"intervalSeconds":10}'
# {"ok":true,"data":{"opened":true,"url":"https://example.com","focused":true,"reload":false,"intervalSeconds":10}}

"$CLI" ui reload-web '{"url":"https://example.com","all":false,"focus":false,"intervalSeconds":10}'
# {"ok":true,"data":{"reloaded":true,"all":false,"focused":false,"url":"https://example.com","intervalSeconds":10}}
```

`ui.open-web` 的 `focus` 默认 `true`；`ui.reload-web` 的 `focus` 默认 `false`（刷新页面时不打断当前对话输入），传入 `--focus` 或 `"focus":true` 可同时聚焦窗口。`intervalSeconds` 支持 `0`（关闭自动刷新）或 `1..=3600` 秒。地址归一化复用地址栏规则：接受 http(s)、`about:blank`、裸域名与搜索词，`javascript:` / `data:` / `file:` 等协议、控制字符与超长输入会被拒绝。这两条命令不写协作数据、不触发 `wise-collab-changed` 刷新广播，只向主工作区窗口派发事件。

`wise open` 与 `wise browse open` 是两条独立能力：前者是 Wise 内置浏览器标签页，后者启动独立的自动化 Chromium（见 `wise-browse` Skill 的 `snapshot` / `assert` / `screenshot`）。Windows 顶层 `wise.cmd` 目前只转发 `browse`，在 Windows 上请用上面的 `"$CLI" ui open-web` 形式。

升级 Wise 后，顶层 `wise` 分发脚本会在 App 启动时按版本标记自动补齐 `open` 分支；手工改过脚本时可用 `wise help` 确认输出里是否包含 `wise open <url>`。

## 完整操作索引

`help` 返回全部命令。下表中 `AGENT` 表示 `{"agentId":"…"}`，`GROUP` 表示 `{"groupId":"…"}`。

| 命令 | 参数 |
| --- | --- |
| `agent list/get/create/update` | `includeArchived`；AGENT；`name/description/config`；AGENT + `expectedRowVersion` 和要更新的元数据/draft |
| `agent config get/set` | AGENT；AGENT + `patch` |
| `agent skills`、`agent mcp` 的 `list/set/add/remove` | AGENT；`bindings`；`binding`；Skill `id` / MCP `serverId` |
| `agent publish/check/enable/disable/archive` | AGENT，publish 可附 `note`；版本操作可附 `expectedRowVersion` |
| `agent duplicate` | AGENT + `name` |
| `agent revision get`、`agent rollback` | AGENT + `revision` / `toRevision` |
| `agent bindings list/bind/unbind` | AGENT + `includeUnbound`；`agent bind` 传项目、仓库、职责、权限、override；`agent unbind` 传 `bindingId` |
| `agent effective` | AGENT + `groupId`，或 `projectId/repositoryId`；可附 `revision` |
| `agent memory list/add/update/delete/clear/revisions` | AGENT + `includeDeleted`；AGENT + `scope/content` 等记忆属性；`memoryId/expectedRevision/content/trust/expiresAt`；`memoryId`；AGENT；`memoryId` |
| `group list/get/create/update/archive/pause/resume` | `includeArchived`；GROUP；创建所需字段见示例；GROUP + `expectedRowVersion/name/scope/maxAutoTurns`；其余用 GROUP |
| `group config get/set` | GROUP；GROUP + `patch` |
| `group skills`、`group mcp` 的 `list/set/add/remove` | 与智能体相同，但用 GROUP |
| `group members list/add/remove` | GROUP；GROUP + `agentId` |
| `group messages list` | GROUP + `after/before/limit`，返回分页游标与消息 |
| `group send` | GROUP + `requestId/content/mentions/mode` |
| `group task retry/cancel` | GROUP + `taskId` |
| `catalog skills list/scan/read/import/link/delete/export` | 无；`path`；`id/sourcePath`；`sourcePath`；`sourcePath`；`name`；`sourcePath/destPath` |
| `catalog skills paths list/add/remove` | 无；`path`；`id` |
| `catalog mcp list/get/save/delete/test` | 无；`serverId`；`name/transport/enabled/source`；`serverId`；`serverId` |
| `repository list`、`project list/create/attach` | 无；无；`name/rootPath`；`projectId/repositoryId` |
| `capabilities get/probe` | 无；读取/重新探测执行环境能力矩阵 |

`config set` 和 Skill/MCP 单项操作的读、合并、写入在同一数据库事务内。传入读取到的 `expectedRowVersion` 可拒绝基于过期配置的修改；不传时使用事务中读取的当前版本。`agent update`、`group update` 是完整更新接口，必须显式传版本。

管理服务只监听 `127.0.0.1`，用 Wise 自动生成的本机管理凭据鉴权。CLI 自动读取 `~/.wise/collab/management.json`，无需手动传密钥。任务的 `X-Wise-Attempt/X-Wise-Secret` 不能授权管理接口；显式 `--attempt` 模式也不能切换为管理命令。

原有任务工具通道：

```sh
"$CLI" --attempt ATTEMPT_ID context
"$CLI" --attempt ATTEMPT_ID group-send '{"requestId":"handoff-001","content":"请协助分析","mentions":["AGENT_ID"],"mode":"discuss"}'
```
