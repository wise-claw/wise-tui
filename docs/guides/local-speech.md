# 本地语音生成

在 MCP Hub 搜索“wise-qwen3-tts”，选择安装。需要先安装 [uv](https://docs.astral.sh/uv/) 并让 `uv` 在 Agent 的 PATH 中可用。在“执行环境”中选择 Codex 或 Claude Code，将语音产物目录设为已存在的仓库目录。Codex 使用用户级配置；Claude Code 可选择 local 或 user 范围。安装会将 Wise 自带的适配器放入本机 Wise 数据目录。

重启对应执行环境的会话后，请求生成语音。首次启动会下载 Python 依赖，首次生成会从 ModelScope 下载官方 Qwen3-TTS 模型；内存达到 16 GB 时默认选择 1.7B CustomVoice，否则选择 0.6B CustomVoice。可在 MCP 环境变量中设置 `WISE_TTS_MODEL=1.7b` 或 `0.6b` 覆盖自动选择；需要联网和足够的磁盘空间。依赖和模型缓存完整后可离线使用，无需 API Key。适配器使用 CUDA（如可用）或 CPU；CPU 推理可能较慢，Apple Silicon 目前也使用 CPU。生成结果为 WAV 文件，会话中可直接播放音频卡片，也可在产物中心“音视频”中打开。长文本应分段，每次最多 2000 字符。

如模型下载失败，可检查网络、磁盘空间和 ModelScope 访问；模型下载和推理可能需要较长时间。如果 Agent 超时，请适当增加其 MCP 启动和工具超时时间。模型保存在 `~/.wise/models/`，完整下载后离线加载。移除 MCP 配置不会删除本地模型缓存；更新 Wise 后重启应用可更新已安装的语音适配器。

模型及运行要求见 [Qwen3-TTS 官方项目](https://github.com/QwenLM/Qwen3-TTS)。
