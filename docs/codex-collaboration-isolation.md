# Codex RPC 协作隔离

协作智能体的 Codex RPC 会话使用独立配置目录。普通 Codex 会话保持原有运行方式。

## 三项能力的实际执行方式

- **独立指令**：智能体 SOUL、AGENTS、Skill 路径与群规则通过 App Server 的 `developerInstructions` 字段传入 `thread/start` / `thread/resume`；用户消息正文保持原文。群消息、仓库任务和只读讨论都走同一条配置通道。
- **记忆隔离**：每个协作尝试有独立的 `CODEX_HOME`，仅保留模型、供应商和必要的登录配置，不复制全局 AGENTS、全局指令文件、原生记忆或 MCP 配置。启动和线程配置均关闭 `memories.use_memories`、`memories.generate_memories`，原生 `config/read` 不能确认关闭时拒绝执行，不回退到用户全局配置。目标仓库中的工程规则继续按原生机制读取。
- **MCP 限制**：在启动线程前读取目标仓库的有效配置，禁用继承的 MCP 与插件项，再通过独立命名空间挂载显式选定的 MCP。命名空间避免同名服务的环境变量、Header 等被项目配置合并。工具白名单转换为原生 `enabled_tools`；选中的服务必须实际初始化，不能悄悄丢弃后继续执行。

协作配置目录在 `~/.wise/collab/codex-rpc/`，目录权限为 `0700`，包含登录数据的文件权限为 `0600`。会话到隔离配置的映射单独持久化，任务完成后从左侧打开该会话继续对话，仍使用原隔离目录。普通会话不会被自动转入此目录。

能力矩阵附带适配器证据版本 `wise-codex-rpc-isolated-profile-v1`；旧的 `codex-rpc = unverified/unsupported` 缓存不再覆盖新适配器的能力。旧 `codex` CLI 探测证据也不会被当作 RPC 隔离证据。

## 使用已有智能体

启动更新后的 Wise，重新执行“检查配置”；通过后再启用智能体。无需将严格隔离改成尽力隔离。若仍有错误，应按实际报告处理缺失 Skill、MCP 初始化失败或仓库不可访问等具体问题。

CLI 同样可检查：

```sh
CLI="$HOME/.wise/collab/bin/wise-collab"
"$CLI" capabilities get
"$CLI" agent check '{"agentId":"AGENT_ID"}'
"$CLI" agent effective '{"agentId":"AGENT_ID","groupId":"GROUP_ID"}'
"$CLI" agent enable '{"agentId":"AGENT_ID"}'
```

## 验证

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib codex_collab_isolation::tests
cargo test --manifest-path src-tauri/Cargo.toml --lib collaboration::

# 使用本机 Codex，验证原生线程创建、配置开关、继承 MCP 不启动、所选 MCP 真正初始化。
WISE_CODEX_TEST_BINARY=/absolute/path/to/codex \
  cargo test --manifest-path src-tauri/Cargo.toml --lib \
  codex_collab_isolation::tests::native_codex -- --ignored --nocapture

# 先启动本地 Vite；从真实 SQLite 回归导出配置，再用实际组件检查显示结果。
bun scripts/acceptance/codex-isolation.accept.mjs http://localhost:16088
```

原生协议验收在 Codex 0.159.3 通过，不发起模型推理，也不需要真实 API Key。它验证配置与工具的初始化，不能替代每个供应商、模型和远程 MCP 的实际调用验收。

参考：[OpenAI App Server 文档](https://learn.chatgpt.com/docs/app-server)、[OpenAI 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)。对应协议字段还使用本机 `codex app-server generate-json-schema --experimental` 核对。
