//! Wise Computer Use Hybrid Engine:
//! - Global 4-tier routing (R0 Code/CLI -> R1 Browser DOM -> R2 S4 Evolved Skills -> R3 Cua AX Batch + main-agent screenshot fallback)
//! - Code-as-Action atomic batch execution with L3 Micro-Reflection state verification
//! - Skill-native Agent S4 evolution backed by SQLite telemetry & automatic circuit breaking
//! - Pure Rust Streamable HTTP MCP Gateway

pub mod commands;
mod control;
pub mod executor;
#[cfg(target_os = "macos")]
mod focus;
pub mod gateway;
pub mod grounding;
pub mod mcp_client;
#[cfg(target_os = "macos")]
mod native_ax;
#[cfg(all(test, target_os = "macos"))]
mod native_tests;
#[cfg(target_os = "macos")]
mod ocr_fallback;
pub mod safety;
mod semantic_point;
pub mod skydive;
pub mod skydive_overlay;
pub mod skydive_window;
mod symbols;
pub mod store;
pub mod vision_ocr;
mod visual_match;
mod workflow;

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};

/// Lock-free runtime performance counters surfaced via gateway `/health` diagnostics.
#[derive(Default)]
pub struct ComputerUseMetrics {
    pub ax_plan_hits: AtomicU64,
    pub ax_plan_steps: AtomicU64,
    pub ax_menu_hits: AtomicU64,
    pub ax_unsupported_skips: AtomicU64,
    pub mcp_calls: AtomicU64,
    pub mcp_concurrent_peak: AtomicU64,
    pub mcp_timeout_recoveries: AtomicU64,
    pub mcp_reconnects: AtomicU64,
    pub ocr_cache_hits: AtomicU64,
    pub ocr_cache_misses: AtomicU64,
    pub frame_decodes_saved: AtomicU64,
    pub auto_heals_succeeded: AtomicU64,
}

impl ComputerUseMetrics {
    pub fn record_concurrent_peak(&self, active: u64) {
        let mut prev = self.mcp_concurrent_peak.load(Ordering::Relaxed);
        while active > prev {
            match self.mcp_concurrent_peak.compare_exchange_weak(
                prev,
                active,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => prev = actual,
            }
        }
    }

    pub fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "axPlanHits": self.ax_plan_hits.load(Ordering::Relaxed),
            "axPlanSteps": self.ax_plan_steps.load(Ordering::Relaxed),
            "axMenuHits": self.ax_menu_hits.load(Ordering::Relaxed),
            "axUnsupportedSkips": self.ax_unsupported_skips.load(Ordering::Relaxed),
            "mcpCalls": self.mcp_calls.load(Ordering::Relaxed),
            "mcpConcurrentPeak": self.mcp_concurrent_peak.load(Ordering::Relaxed),
            "mcpTimeoutRecoveries": self.mcp_timeout_recoveries.load(Ordering::Relaxed),
            "mcpReconnects": self.mcp_reconnects.load(Ordering::Relaxed),
            "ocrCacheHits": self.ocr_cache_hits.load(Ordering::Relaxed),
            "ocrCacheMisses": self.ocr_cache_misses.load(Ordering::Relaxed),
            "frameDecodesSaved": self.frame_decodes_saved.load(Ordering::Relaxed),
            "autoHealsSucceeded": self.auto_heals_succeeded.load(Ordering::Relaxed),
        })
    }
}

pub fn metrics() -> &'static ComputerUseMetrics {
    static METRICS: std::sync::OnceLock<ComputerUseMetrics> = std::sync::OnceLock::new();
    METRICS.get_or_init(ComputerUseMetrics::default)
}

pub const CONFIG_SETTING_KEY: &str = "computer_use:config:v1";
pub const GATEWAY_CREDENTIALS_SETTING_KEY: &str = "computer_use:gateway_endpoint:v1";
pub const PREFERRED_GATEWAY_PORT: u16 = 43829;
pub const ROUTER_SKILL_NAME: &str = "wise-computer-use-router";
pub const DEFAULT_CIRCUIT_BREAKER_THRESHOLD: i64 = 2;
pub const DEFAULT_CUA_SESSION_NAME: &str = "wise-cu";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedGatewayCredentials {
    pub port: u16,
    pub auth_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ComputerUseMode {
    Hybrid,
    CuaOnly,
}

impl Default for ComputerUseMode {
    fn default() -> Self {
        Self::Hybrid
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SkydiveExecutionMode {
    Background,
    Drive,
    DryRun,
}

impl Default for SkydiveExecutionMode {
    fn default() -> Self {
        Self::Background
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SkydiveActionSpeed {
    Instant,
    Normal,
    Deliberate,
}

impl Default for SkydiveActionSpeed {
    fn default() -> Self {
        Self::Normal
    }
}

impl SkydiveActionSpeed {
    pub fn step_delay_ms(self) -> u64 {
        match self {
            Self::Instant => 0,
            Self::Normal => 160,
            Self::Deliberate => 460,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GroundingProvider {
    Disabled,
    OpenaiCompat,
    Anthropic,
}

impl Default for GroundingProvider {
    fn default() -> Self {
        Self::Disabled
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VisualGroundingConfig {
    /// Distinguish an intentionally selected local service from legacy defaults.
    #[serde(default)]
    pub user_configured: bool,
    #[serde(default)]
    pub provider: GroundingProvider,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_true")]
    pub normalized_1000: bool,
    #[serde(default = "default_grounding_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_true() -> bool {
    true
}

fn default_grounding_timeout_ms() -> u64 {
    12_000
}

fn default_circuit_breaker_threshold() -> i64 {
    DEFAULT_CIRCUIT_BREAKER_THRESHOLD
}

impl Default for VisualGroundingConfig {
    fn default() -> Self {
        Self {
            user_configured: false,
            provider: GroundingProvider::Disabled,
            base_url: String::new(),
            model: String::new(),
            api_key: String::new(),
            normalized_1000: true,
            timeout_ms: default_grounding_timeout_ms(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseConfig {
    #[serde(default)]
    pub mode: ComputerUseMode,
    #[serde(default = "default_true")]
    pub micro_reflection: bool,
    #[serde(default = "default_true")]
    pub record_trajectories: bool,
    #[serde(default = "default_circuit_breaker_threshold")]
    pub circuit_breaker_threshold: i64,
    #[serde(default = "default_true")]
    pub prefer_browser_dom_route: bool,
    /// 使用 `since: "latest"` 增量读取窗口 AX 树变化，显著降低多轮快照耗时与 Token 消耗。
    #[serde(default = "default_true")]
    pub incremental_diff_reads: bool,
    /// 仅在辅助功能授权且原生控件可唯一定位时直接操作。
    #[serde(default = "default_true")]
    pub native_ax_actions: bool,
    /// 当目标窗口 AX 树缺失或为空（如 Canvas/自绘界面）时，自动调用系统级 `parse_visual_regions` 提取文字与图标区域坐标（无需本地大模型）。
    #[serde(default = "default_true")]
    pub auto_visual_regions_on_empty_ax: bool,
    /// 默认关闭以严格保持后台无感操控；开启后当后台注入被目标框架拒绝时允许单步短暂切到前台完成动作并立即恢复原应用焦点。
    #[serde(default)]
    pub allow_foreground_fallback: bool,
    /// 代码级安全围栏：拦截敏感密码/钥匙串应用以及未确认的高风险不可逆操作（如支付、注销、永久删除、Cmd+Q）。
    #[serde(default = "default_true")]
    pub safety_guard_enabled: bool,
    /// 自定义受保护应用列表（bundleId 或应用名子串）；为空时使用内置默认清单。
    #[serde(default)]
    pub protected_apps: Vec<String>,
    /// 开启 Skydive 屏幕视觉叠加层与陪伴浮窗体验。
    #[serde(default = "default_true")]
    pub skydive_enabled: bool,
    /// Skydive 执行模式：background（后台无感）、drive（前台协同）、dry_run（预演不落盘）。
    #[serde(default)]
    pub skydive_execution_mode: SkydiveExecutionMode,
    /// Skydive 动作节奏：instant（极速）、normal（标准）、deliberate（演示慢速）。
    #[serde(default)]
    pub skydive_action_speed: SkydiveActionSpeed,
    /// 高风险动作弹出实时确认卡片（允许/拦截），而不是仅返回文本错误。
    #[serde(default = "default_true")]
    pub skydive_interactive_safety: bool,
    /// 启用全局双击 Esc 紧急急停。
    #[serde(default = "default_true")]
    pub skydive_double_esc_stop: bool,
    /// 前台协同模式下检测到用户物理键鼠操作时自动暂停让权。
    #[serde(default = "default_true")]
    pub skydive_user_override_on_input: bool,
    /// 隐私锁窗：仅允许操作指定应用（应用名或 bundleId 子串），其余应用一律拦截。
    #[serde(default)]
    pub skydive_private_scope_app: Option<String>,
    #[serde(default)]
    pub grounding: VisualGroundingConfig,
}

impl Default for ComputerUseConfig {
    fn default() -> Self {
        Self {
            mode: ComputerUseMode::Hybrid,
            micro_reflection: true,
            record_trajectories: true,
            circuit_breaker_threshold: DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
            prefer_browser_dom_route: true,
            incremental_diff_reads: true,
            native_ax_actions: true,
            auto_visual_regions_on_empty_ax: true,
            allow_foreground_fallback: false,
            safety_guard_enabled: true,
            protected_apps: Vec::new(),
            skydive_enabled: true,
            skydive_execution_mode: SkydiveExecutionMode::Background,
            skydive_action_speed: SkydiveActionSpeed::Normal,
            skydive_interactive_safety: true,
            skydive_double_esc_stop: true,
            skydive_user_override_on_input: true,
            skydive_private_scope_app: None,
            grounding: VisualGroundingConfig::default(),
        }
    }
}

impl ComputerUseConfig {
    /// Returns the inter-step pacing delay applied by the MCP gateway.
    /// Silent background execution runs at full native speed unless the user explicitly selected
    /// `Deliberate` demo pacing, so multi-step batches keep the native macOS AX fast path active.
    pub fn effective_step_delay_ms(&self) -> u64 {
        if !self.skydive_enabled {
            return 0;
        }
        match self.skydive_execution_mode {
            SkydiveExecutionMode::Background
                if self.skydive_action_speed != SkydiveActionSpeed::Deliberate =>
            {
                0
            }
            _ => self.skydive_action_speed.step_delay_ms(),
        }
    }

    pub fn sanitized(mut self) -> Self {
        self.grounding.base_url = self.grounding.base_url.trim().trim_end_matches('/').to_string();
        self.grounding.model = self.grounding.model.trim().to_string();
        self.grounding.api_key = self.grounding.api_key.trim().to_string();
        self.grounding.timeout_ms = self.grounding.timeout_ms.clamp(1_500, 60_000);
        // Clean up legacy auto-populated local Ollama defaults so desktop control never probes local models.
        let is_legacy_local_default = !self.grounding.user_configured
            && self.grounding.provider == GroundingProvider::OpenaiCompat
            && self.grounding.api_key.is_empty()
            && (self.grounding.base_url.eq_ignore_ascii_case("http://localhost:11434/v1")
                || self.grounding.base_url.eq_ignore_ascii_case("http://127.0.0.1:11434/v1"))
            && self.grounding.model.eq_ignore_ascii_case("mai-ui:8b");
        if is_legacy_local_default {
            self.grounding.provider = GroundingProvider::Disabled;
            self.grounding.base_url.clear();
            self.grounding.model.clear();
        }
        self.circuit_breaker_threshold = self.circuit_breaker_threshold.clamp(1, 10);
        self.protected_apps = self
            .protected_apps
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        self.skydive_private_scope_app = self
            .skydive_private_scope_app
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseGatewayStatus {
    pub running: bool,
    #[serde(default)]
    pub paused: bool,
    pub url: Option<String>,
    pub auth_token: Option<String>,
    pub router_skill_installed: bool,
    pub router_skill_path: Option<String>,
    pub active_skill_count: i64,
    pub stale_skill_count: i64,
    pub candidate_trajectory_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseSkillRecord {
    pub id: String,
    pub app_bundle_id: String,
    pub skill_name: String,
    pub display_name: String,
    pub description: String,
    pub status: String,
    pub skill_dir: String,
    pub success_count: i64,
    pub failure_count: i64,
    pub consecutive_failures: i64,
    pub avg_duration_ms: i64,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseTrajectoryRecord {
    pub id: String,
    pub app_bundle_id: String,
    pub route_tier: String,
    pub goal: String,
    pub step_count: i64,
    pub success: bool,
    pub duration_ms: i64,
    pub steps_json: String,
    pub error_summary: Option<String>,
    pub distilled_skill_id: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DistillationCandidate {
    pub app_bundle_id: String,
    pub sample_goal: String,
    pub run_count: i64,
    pub avg_steps: f64,
    pub avg_duration_ms: i64,
    pub latest_trajectory_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_disables_visual_grounding_and_clears_legacy_local_ollama_defaults() {
        let def = ComputerUseConfig::default();
        assert_eq!(def.grounding.provider, GroundingProvider::Disabled);
        assert!(def.grounding.base_url.is_empty());
        assert!(def.grounding.model.is_empty());

        let original = ComputerUseConfig {
            grounding: VisualGroundingConfig {
                user_configured: false,
                provider: GroundingProvider::OpenaiCompat,
                base_url: "http://localhost:11434/v1/".to_string(),
                model: "mai-ui:8b".to_string(),
                api_key: String::new(),
                normalized_1000: true,
                timeout_ms: 12_000,
            },
            ..ComputerUseConfig::default()
        };
        let mut chosen = original.clone();
        chosen.grounding.user_configured = true;
        assert_eq!(chosen.sanitized().grounding.provider, GroundingProvider::OpenaiCompat);
        let legacy = original.sanitized();
        assert_eq!(legacy.grounding.provider, GroundingProvider::Disabled);
        assert!(legacy.grounding.base_url.is_empty());
        assert!(legacy.grounding.model.is_empty());
    }

    #[test]
    fn effective_step_delay_keeps_background_normal_at_full_native_speed() {
        let mut cfg = ComputerUseConfig::default();
        assert_eq!(cfg.skydive_execution_mode, SkydiveExecutionMode::Background);
        assert_eq!(cfg.skydive_action_speed, SkydiveActionSpeed::Normal);
        assert_eq!(cfg.effective_step_delay_ms(), 0);

        cfg.skydive_action_speed = SkydiveActionSpeed::Deliberate;
        assert_eq!(cfg.effective_step_delay_ms(), 460);

        cfg.skydive_execution_mode = SkydiveExecutionMode::Drive;
        cfg.skydive_action_speed = SkydiveActionSpeed::Normal;
        assert_eq!(cfg.effective_step_delay_ms(), 160);

        cfg.skydive_action_speed = SkydiveActionSpeed::Instant;
        assert_eq!(cfg.effective_step_delay_ms(), 0);

        cfg.skydive_action_speed = SkydiveActionSpeed::Deliberate;
        cfg.skydive_enabled = false;
        assert_eq!(cfg.effective_step_delay_ms(), 0);
    }
}
