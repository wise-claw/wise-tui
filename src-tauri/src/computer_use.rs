//! Wise Computer Use Hybrid Engine:
//! - Global 5-tier routing (R0 Code/CLI -> R1 Browser DOM -> R2 S4 Evolved Skills -> R3 Cua AX Batch -> R4 Visual Grounding)
//! - Code-as-Action atomic batch execution with L3 Micro-Reflection state verification
//! - Skill-native Agent S4 evolution backed by SQLite telemetry & automatic circuit breaking
//! - Pure Rust Streamable HTTP MCP Gateway

pub mod commands;
pub mod executor;
pub mod gateway;
pub mod grounding;
pub mod store;

use serde::{Deserialize, Serialize};

pub const CONFIG_SETTING_KEY: &str = "computer_use:config:v1";
pub const ROUTER_SKILL_NAME: &str = "wise-computer-use-router";
pub const DEFAULT_CIRCUIT_BREAKER_THRESHOLD: i64 = 2;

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GroundingProvider {
    Disabled,
    OpenaiCompat,
    Anthropic,
}

impl Default for GroundingProvider {
    fn default() -> Self {
        Self::OpenaiCompat
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VisualGroundingConfig {
    #[serde(default)]
    pub provider: GroundingProvider,
    #[serde(default = "default_grounding_base_url")]
    pub base_url: String,
    #[serde(default = "default_grounding_model")]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_true")]
    pub normalized_1000: bool,
    #[serde(default = "default_grounding_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_grounding_base_url() -> String {
    "http://localhost:11434/v1".to_string()
}

fn default_grounding_model() -> String {
    "mai-ui:8b".to_string()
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
            provider: GroundingProvider::OpenaiCompat,
            base_url: default_grounding_base_url(),
            model: default_grounding_model(),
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
            grounding: VisualGroundingConfig::default(),
        }
    }
}

impl ComputerUseConfig {
    pub fn sanitized(mut self) -> Self {
        self.grounding.base_url = self.grounding.base_url.trim().trim_end_matches('/').to_string();
        self.grounding.model = self.grounding.model.trim().to_string();
        self.grounding.api_key = self.grounding.api_key.trim().to_string();
        self.grounding.timeout_ms = self.grounding.timeout_ms.clamp(1_500, 60_000);
        self.circuit_breaker_threshold = self.circuit_breaker_threshold.clamp(1, 10);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseGatewayStatus {
    pub running: bool,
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
