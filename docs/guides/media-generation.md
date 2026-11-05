# 语音与视频生成

在 MCP Hub 搜索 MiniMax，安装官方 MCP 服务。需要先安装 `uv`（提供 `uvx`），并准备 MiniMax API Key。中国大陆和国际账号分别使用 `https://api.minimaxi.com` 和 `https://api.minimax.io`，地址与 Key 的地区必须一致。调用生成服务可能产生费用。

建议在打开仓库后选择 local 范围，产物目录使用当前仓库，返回方式选择“本地文件”。Key 会保存在所选 MCP 配置中，请勿将它提交到共享仓库。配置完成后，在支持该 MCP 配置的 Claude 会话中请求生成语音或视频；视频可能需要等待并查询任务结果。完成后在产物中心的“音视频”分类中打开文件。

常见音频和 MP4、WebM 等视频可在应用内播放，具体编码支持取决于系统。超过 45 MB 的媒体文件通过系统默认应用打开；其他视频格式也交给系统应用处理。若选择链接返回方式，需要先将生成文件保存到仓库才能在产物中心浏览。

服务说明：[MiniMax 官方 MCP](https://github.com/MiniMax-AI/MiniMax-MCP)。
