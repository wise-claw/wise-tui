# 联网搜索（自托管 SearXNG）

Wise 通过 MCP 把联网搜索交给 Agent。推荐方案是自托管 [SearXNG](https://docs.searxng.org/) 加社区常用的 [`mcp-searxng`](https://github.com/ihor-sokoliuk/mcp-searxng)：不需要搜索 API Key，查询不会直接绑定到单一搜索供应商，Agent 可获得搜索、URL 阅读、查询建议和实例能力探测四类工具。

```text
Wise 会话 → mcp-searxng (stdio) → SearXNG → Google / Bing / DuckDuckGo …
```

## 1. 启动 SearXNG

仓库内提供了最小可用的 Docker Compose 配置和一键脚本：

```bash
cd extras/searxng
./install.sh                 # 生成 .env、拉镜像、启动并等待 JSON 接口就绪
./install.sh --port 8899     # 换端口（默认 8888）
./install.sh status          # 状态 + 接口自检
./install.sh down            # 停止，保留配置与缓存
```

想手动控制时等价于：

```bash
cd extras/searxng
cp .env.example .env
openssl rand -hex 32
# 将输出写入 .env 的 SEARXNG_SECRET
docker compose up -d
```

默认地址是 `http://localhost:8888`，只监听本机回环地址。`core-config/settings.yml` 已开启 `search.formats: [html, json]`，这是 `mcp-searxng` 正常工作的前提。

验证：

```bash
curl -sS 'http://localhost:8888/search?q=searxng&format=json' | head -c 300
```

返回 HTML、403 或 `results` 字段缺失时，先检查 `settings.yml` 和容器日志，不要直接安装 MCP。

## 2. 在 Wise 中安装

1. 打开「MCP 工具」→「推荐接入」，搜索「SearXNG 联网搜索」。
2. 实例地址填写 `http://localhost:8888`，点击「测试连接」。
3. 选择执行环境：
   - Codex：写入用户级 MCP 配置。
   - Claude Code：可选 user 或 local 范围。
4. 安装后重启对应会话，让 Agent 重新发现工具。

`npx` 方式需要 Node.js 22 或更高版本。若使用远程 SearXNG，请把地址换成实际 HTTPS 地址，并确保实例允许 Wise 所在机器访问。

## 3. Agent 可用工具

| 工具 | 用途 |
|---|---|
| `searxng_web_search` | 网页搜索、分页和结果筛选 |
| `searxng_search_suggestions` | 查询补全与改写 |
| `searxng_instance_info` | 查看实例分类、引擎和默认配置 |
| `web_url_read` | 把已知 URL 读取为文本或 Markdown |

安装成功后，可以直接要求 Agent「搜索最近一周的某个技术变更，并给出带来源链接的结论」。

## 4. 常见问题

- **测试连接返回 403**：确认 `search.formats` 包含 `json`，并检查反向代理是否拦截了 `format=json`。
- **返回 HTML**：SearXNG 没有开启 JSON 输出；修改 `settings.yml` 后重启容器。
- **搜索为空**：部分上游引擎可能被限流或不可达；查看 `unresponsive_engines` 并更换引擎/出口网络。
- **安装后工具不可见**：重启会话；确认 MCP 名称没有被其他同名配置覆盖。
- **远程访问**：不要把本机 `8888` 直接暴露到公网。使用 HTTPS 反向代理、认证和访问控制。
- **日志里的 `ahmia` / `torch` 注册失败**：这是默认 Tor 引擎在没有 Tor 代理时的提示，不影响常规网页搜索。
