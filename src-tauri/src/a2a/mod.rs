//! Agent2Agent (A2A) 协议支持模块：
//! - `protocol`: 标准 Agent Card / JSON-RPC 2.0 / Task / Message / Part / Artifact / SSE 事件模型
//! - `storage`: SQLite 持久化（外部 A2A 智能体目录、双向任务台账、本地 A2A 服务配置）
//! - `client`: 标准 A2A 发现与调用客户端（支持 `message/send`、`message/stream` SSE、`tasks/get`、`tasks/cancel`）
//! - `server`: 标准 A2A HTTP/JSON-RPC/SSE 服务端（Axum），将 Wise 本地智能体暴露为标准 A2A Agent
//! - `commands`: Tauri 前端命令入口

pub mod client;
pub mod commands;
pub mod protocol;
pub mod server;
pub mod storage;
