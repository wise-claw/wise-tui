# 自托管 SearXNG（Wise 联网搜索）

这套配置把 SearXNG 绑定在 `127.0.0.1:8888`，只允许本机访问，并开启 JSON 输出，供 Wise 的 `mcp-searxng` 使用。

## 启动

推荐用一键脚本（幂等，可重复执行）：

```bash
cd extras/searxng
./install.sh                 # 默认监听 127.0.0.1:8888
./install.sh --port 8899     # 换端口
./install.sh status          # 查看状态 + JSON 接口自检
./install.sh logs            # 跟踪日志
./install.sh down            # 停止，保留配置与缓存
./install.sh uninstall       # 删除容器与缓存卷（--purge 同时删除 .env）
```

脚本会做这些事：检查 Docker / Compose、生成带随机 `SEARXNG_SECRET` 的 `.env`、拉镜像、`docker compose up -d`，然后轮询 `/search?...&format=json` 直到真的能返回 JSON 才报成功。

手动启动等价于：

```bash
cd extras/searxng
cp .env.example .env
# 把 .env 中的 SEARXNG_SECRET 换成 openssl rand -hex 32 的输出
docker compose up -d
```

验证 JSON 接口：

```bash
curl -sS 'http://localhost:8888/search?q=searxng&format=json' | head -c 300
```

能返回包含 `"results"` 的 JSON 即可。随后在 Wise 的 MCP Hub 中搜索「SearXNG 联网搜索」，填写 `http://localhost:8888`，先点「测试连接」，再安装到 Codex 或 Claude Code。

## 维护

```bash
docker compose logs -f searxng
docker compose pull
docker compose up -d
docker compose down
```

配置目录是 `core-config/`，缓存保存在 Docker volume 中。修改 `settings.yml` 后执行 `docker compose restart searxng`。

## 安全提示

- 不要把 `8888` 端口直接暴露到公网；需要远程访问时请放在带认证的反向代理之后。
- 不要提交 `.env`；为每个实例生成独立的 `SEARXNG_SECRET`。
- `limiter: false` 适合本机单用户。多人共享实例应开启 limiter 并配置 Redis/Valkey。
