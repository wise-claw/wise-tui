//! SQLite（rusqlite）+ `migrations/` 内 SQL 顺序执行。

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseMessageListItem {
    pub id: String,
    pub conversation_id: String,
    pub body: String,
    pub created_at: String,
    pub read_at: Option<String>,
}

const MIGRATION_001: &str = include_str!("../migrations/001_init.sql");
const MIGRATION_002: &str = include_str!("../migrations/002_mascot_prefs_toast.sql");
const MIGRATION_003: &str = include_str!("../migrations/003_projects_and_settings.sql");
const MIGRATION_004: &str = include_str!("../migrations/004_prd_task_split_results.sql");
const MIGRATION_006: &str = include_str!("../migrations/006_workflow_store.sql");
const MIGRATION_007: &str = include_str!("../migrations/007_employee_workflow.sql");
const MIGRATION_008: &str = include_str!("../migrations/008_employee_repository_mapping.sql");
const MIGRATION_009: &str = include_str!("../migrations/009_employee_display_order.sql");
const MIGRATION_010: &str = include_str!("../migrations/010_workflow_graph.sql");
const MIGRATION_011: &str = include_str!("../migrations/011_task_event_acceptance_idempotency.sql");
const MIGRATION_012: &str = include_str!("../migrations/012_prd_executable_tasks.sql");
const MIGRATION_013: &str = include_str!("../migrations/013_project_icon_badge.sql");
const MIGRATION_014: &str = include_str!("../migrations/014_project_repository_display_order.sql");
const MIGRATION_015: &str = include_str!("../migrations/015_project_prd_scope.sql");
const MIGRATION_016: &str = include_str!("../migrations/016_project_trellis_root.sql");
const MIGRATION_017: &str = include_str!("../migrations/017_code_knowledge_graph.sql");
const MIGRATION_018: &str = include_str!("../migrations/018_code_knowledge_graph_relax_checks.sql");
const MIGRATION_019: &str =
    include_str!("../migrations/019_code_knowledge_graph_indexing_current_file.sql");
const MIGRATION_020: &str = include_str!("../migrations/020_mission_control.sql");
const MIGRATION_021: &str = include_str!("../migrations/021_mission_control_planning_evidence.sql");
const MIGRATION_022: &str = include_str!("../migrations/022_trellis_runtime.sql");
const MIGRATION_023: &str = include_str!("../migrations/023_agent_custom.sql");
const MIGRATION_024: &str = include_str!("../migrations/024_skills_external_path.sql");
const MIGRATION_025: &str = include_str!("../migrations/025_mcp_server.sql");
const MIGRATION_026: &str = include_str!("../migrations/026_assistant_custom.sql");
const MIGRATION_027: &str = include_str!("../migrations/027_assistant_id.sql");
const MIGRATION_028: &str = include_str!("../migrations/028_assistant_overrides.sql");
const MIGRATION_029: &str =
    include_str!("../migrations/029_migrate_prompt_layers_into_assistant_overrides.sql");
const MIGRATION_030: &str = include_str!("../migrations/030_employee_execution_engine.sql");
const MIGRATION_031: &str = include_str!("../migrations/031_workspace_inspector.sql");
const MIGRATION_033: &str = include_str!("../migrations/033_workspace_todos.sql");
const MIGRATION_034: &str = include_str!("../migrations/034_execution_environment_dispatch.sql");
const MIGRATION_035: &str = include_str!("../migrations/035_workspace_quick_actions_pinned.sql");
const MIGRATION_036: &str = include_str!("../migrations/036_project_open_app_id.sql");
const MIGRATION_037: &str = include_str!("../migrations/037_assistant_custom_entry.sql");
const MIGRATION_038: &str = include_str!("../migrations/038_assistant_hidden.sql");
const MIGRATION_040: &str = include_str!("../migrations/040_employee_default_instruction.sql");
const MIGRATION_041: &str = include_str!("../migrations/041_drop_code_knowledge_graph.sql");
const MIGRATION_042: &str = include_str!("../migrations/042_drop_workspace_memos.sql");
const MIGRATION_043: &str = include_str!("../migrations/043_drop_trellis_mission_prd.sql");
const MIGRATION_044: &str = include_str!("../migrations/044_session_feedback_loop.sql");
const MIGRATION_045: &str = include_str!("../migrations/045_task_events_index.sql");
const MIGRATION_046: &str = include_str!("../migrations/046_tasks_workflow_index.sql");
const MIGRATION_047: &str = include_str!("../migrations/047_workspace_todos_global_scope.sql");
const MIGRATION_049: &str = include_str!("../migrations/049_workspace_global_memo.sql");
const MIGRATION_050: &str = include_str!("../migrations/050_terminal_quick_commands.sql");
const MIGRATION_052: &str = include_str!("../migrations/052_workspace_quick_actions_category.sql");
const MIGRATION_053: &str = include_str!("../migrations/053_assistant_custom_script_file.sql");
const MIGRATION_054: &str = include_str!("../migrations/054_collaboration.sql");
const MIGRATION_055: &str = include_str!("../migrations/055_agent_groups.sql");
const MIGRATION_058: &str = include_str!("../migrations/058_agent_immediate_use.sql");
const MIGRATION_057: &str = include_str!("../migrations/057_global_agent_automation.sql");
const MIGRATION_056: &str = include_str!("../migrations/056_agent_groups_runtime.sql");
const MIGRATION_059: &str = include_str!("../migrations/059_workspace_todos_quadrant.sql");
const MIGRATION_060: &str = include_str!("../migrations/060_harness_evolution.sql");
const MIGRATION_061: &str = include_str!("../migrations/061_bot_workbench.sql");
const MIGRATION_062: &str = include_str!("../migrations/062_performance_indexes.sql");
const MIGRATION_063: &str = include_str!("../migrations/063_harness_verification_gate.sql");
const MIGRATION_064: &str = include_str!("../migrations/064_harness_skill_telemetry_and_compiler.sql");
const MIGRATION_065: &str = include_str!("../migrations/065_harness_eval_gate.sql");
const MIGRATION_066: &str = include_str!("../migrations/066_harness_multi_engine_arena.sql");
const MIGRATION_067: &str = include_str!("../migrations/067_worktree_review_inbox.sql");
const MIGRATION_068: &str = include_str!("../migrations/068_incident_pipeline.sql");
const MIGRATION_069: &str = include_str!("../migrations/069_worktree_inbox_autonomy.sql");
const MIGRATION_070: &str = include_str!("../migrations/070_worktree_inbox_pr_loop.sql");
const MIGRATION_071: &str = include_str!("../migrations/071_worktree_preview_e2e.sql");
const MIGRATION_072: &str = include_str!("../migrations/072_worktree_autonomy_policy.sql");
const MIGRATION_073: &str = include_str!("../migrations/073_worktree_triggers_and_dag.sql");
const MIGRATION_074: &str = include_str!("../migrations/074_bot_studio_orchestration.sql");
const MIGRATION_075: &str = include_str!("../migrations/075_a2a_protocol.sql");
const MIGRATION_076: &str = include_str!("../migrations/076_a2a_enhancements.sql");
const MIGRATION_077: &str = include_str!("../migrations/077_performance_indexes_v2.sql");
const MIGRATION_078: &str = include_str!("../migrations/078_computer_use_hybrid.sql");
const MIGRATION_079: &str = include_str!("../migrations/079_bot_teams.sql");
const MIGRATION_080: &str = include_str!("../migrations/080_bot_team_leader.sql");
const PLATFORM_SPLIT_PROMPT_SEED_JSON: &str =
    include_str!("../migrations/005_platform_split_prompt_seed.json");

enum MigrationAction {
    Sql(&'static str),
    Seed(fn(&Connection) -> Result<(), String>),
}

struct Migration {
    name: &'static str,
    action: MigrationAction,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        name: "001_init",
        action: MigrationAction::Sql(MIGRATION_001),
    },
    Migration {
        name: "002_mascot_prefs_toast",
        action: MigrationAction::Sql(MIGRATION_002),
    },
    Migration {
        name: "003_projects_and_settings",
        action: MigrationAction::Sql(MIGRATION_003),
    },
    Migration {
        name: "004_prd_task_split_results",
        action: MigrationAction::Sql(MIGRATION_004),
    },
    Migration {
        name: "005_platform_split_prompt_default",
        action: MigrationAction::Seed(seed_platform_split_prompt_default),
    },
    Migration {
        name: "006_workflow_store",
        action: MigrationAction::Sql(MIGRATION_006),
    },
    Migration {
        name: "007_employee_workflow",
        action: MigrationAction::Sql(MIGRATION_007),
    },
    Migration {
        name: "008_employee_repository_mapping",
        action: MigrationAction::Sql(MIGRATION_008),
    },
    Migration {
        name: "009_employee_display_order",
        action: MigrationAction::Sql(MIGRATION_009),
    },
    Migration {
        name: "010_workflow_graph",
        action: MigrationAction::Sql(MIGRATION_010),
    },
    Migration {
        name: "011_task_event_acceptance_idempotency",
        action: MigrationAction::Sql(MIGRATION_011),
    },
    Migration {
        name: "012_prd_executable_tasks",
        action: MigrationAction::Sql(MIGRATION_012),
    },
    Migration {
        name: "013_project_icon_badge",
        action: MigrationAction::Sql(MIGRATION_013),
    },
    Migration {
        name: "014_project_repository_display_order",
        action: MigrationAction::Sql(MIGRATION_014),
    },
    Migration {
        name: "015_project_prd_scope",
        action: MigrationAction::Sql(MIGRATION_015),
    },
    Migration {
        name: "016_project_trellis_root",
        action: MigrationAction::Sql(MIGRATION_016),
    },
    Migration {
        name: "017_code_knowledge_graph",
        action: MigrationAction::Sql(MIGRATION_017),
    },
    Migration {
        name: "018_code_knowledge_graph_relax_checks",
        action: MigrationAction::Sql(MIGRATION_018),
    },
    Migration {
        name: "019_code_knowledge_graph_indexing_current_file",
        action: MigrationAction::Sql(MIGRATION_019),
    },
    Migration {
        name: "020_mission_control",
        action: MigrationAction::Sql(MIGRATION_020),
    },
    Migration {
        name: "021_mission_control_planning_evidence",
        action: MigrationAction::Sql(MIGRATION_021),
    },
    Migration {
        name: "022_trellis_runtime",
        action: MigrationAction::Sql(MIGRATION_022),
    },
    Migration {
        name: "023_agent_custom",
        action: MigrationAction::Sql(MIGRATION_023),
    },
    Migration {
        name: "024_skills_external_path",
        action: MigrationAction::Sql(MIGRATION_024),
    },
    Migration {
        name: "025_mcp_server",
        action: MigrationAction::Sql(MIGRATION_025),
    },
    Migration {
        name: "026_assistant_custom",
        action: MigrationAction::Sql(MIGRATION_026),
    },
    Migration {
        name: "027_assistant_id",
        action: MigrationAction::Sql(MIGRATION_027),
    },
    Migration {
        name: "028_assistant_overrides",
        action: MigrationAction::Sql(MIGRATION_028),
    },
    Migration {
        name: "029_migrate_prompt_layers_into_assistant_overrides",
        action: MigrationAction::Sql(MIGRATION_029),
    },
    Migration {
        name: "030_employee_execution_engine",
        action: MigrationAction::Sql(MIGRATION_030),
    },
    Migration {
        name: "031_workspace_inspector",
        action: MigrationAction::Sql(MIGRATION_031),
    },
    Migration {
        name: "032_migrate_workspace_inspector_from_app_settings",
        action: MigrationAction::Seed(crate::workspace_inspector_db::seed_migrate_workspace_inspector_from_app_settings),
    },
    Migration {
        name: "033_workspace_todos",
        action: MigrationAction::Sql(MIGRATION_033),
    },
    Migration {
        name: "034_execution_environment_dispatch",
        action: MigrationAction::Sql(MIGRATION_034),
    },
    Migration {
        name: "035_workspace_quick_actions_pinned",
        action: MigrationAction::Sql(MIGRATION_035),
    },
    Migration {
        name: "036_project_open_app_id",
        action: MigrationAction::Sql(MIGRATION_036),
    },
    Migration {
        name: "037_assistant_custom_entry",
        action: MigrationAction::Sql(MIGRATION_037),
    },
    Migration {
        name: "038_assistant_hidden",
        action: MigrationAction::Sql(MIGRATION_038),
    },
    Migration {
        name: "039_workspace_quick_actions_pinned_repair",
        action: MigrationAction::Seed(crate::workspace_inspector_db::ensure_workspace_quick_actions_pinned_column),
    },
    Migration {
        name: "040_employee_default_instruction",
        action: MigrationAction::Sql(MIGRATION_040),
    },
    Migration {
        name: "041_drop_code_knowledge_graph",
        action: MigrationAction::Sql(MIGRATION_041),
    },
    Migration {
        name: "042_drop_workspace_memos",
        action: MigrationAction::Sql(MIGRATION_042),
    },
    Migration {
        name: "043_drop_trellis_mission_prd",
        action: MigrationAction::Sql(MIGRATION_043),
    },
    Migration {
        name: "044_session_feedback_loop",
        action: MigrationAction::Sql(MIGRATION_044),
    },
    Migration {
        name: "045_task_events_index",
        action: MigrationAction::Sql(MIGRATION_045),
    },
    Migration {
        name: "046_tasks_workflow_index",
        action: MigrationAction::Sql(MIGRATION_046),
    },
    Migration {
        name: "047_workspace_todos_global_scope",
        action: MigrationAction::Sql(MIGRATION_047),
    },
    Migration {
        name: "048_workspace_todos_global_seed",
        action: MigrationAction::Seed(crate::workspace_inspector_db::seed_migrate_workspace_todos_to_global),
    },
    Migration {
        name: "049_workspace_global_memo",
        action: MigrationAction::Sql(MIGRATION_049),
    },
    Migration {
        name: "050_terminal_quick_commands",
        action: MigrationAction::Sql(MIGRATION_050),
    },
    Migration {
        name: "051_terminal_quick_commands_seed",
        action: MigrationAction::Seed(
            crate::terminal_quick_commands_db::seed_migrate_terminal_quick_commands_from_app_settings,
        ),
    },
    Migration {
        name: "052_workspace_quick_actions_category",
        action: MigrationAction::Sql(MIGRATION_052),
    },
    Migration {
        name: "053_assistant_custom_script_file",
        action: MigrationAction::Sql(MIGRATION_053),
    },
    Migration {
        name: "054_collaboration",
        action: MigrationAction::Sql(MIGRATION_054),
    },
    Migration {
        name: "055_agent_groups",
        action: MigrationAction::Sql(MIGRATION_055),
    },
    Migration {
        name: "056_agent_groups_runtime",
        action: MigrationAction::Sql(MIGRATION_056),
    },
    Migration { name: "057_global_agent_automation", action: MigrationAction::Sql(MIGRATION_057) },
    Migration { name: "058_agent_immediate_use", action: MigrationAction::Sql(MIGRATION_058) },
    Migration { name: "059_workspace_todos_quadrant", action: MigrationAction::Sql(MIGRATION_059) },
    Migration { name: "060_harness_evolution", action: MigrationAction::Sql(MIGRATION_060) },
    Migration { name: "061_bot_workbench", action: MigrationAction::Sql(MIGRATION_061) },
    Migration { name: "062_performance_indexes", action: MigrationAction::Sql(MIGRATION_062) },
    Migration { name: "063_harness_verification_gate", action: MigrationAction::Sql(MIGRATION_063) },
    Migration { name: "064_harness_skill_telemetry_and_compiler", action: MigrationAction::Sql(MIGRATION_064) },
    Migration { name: "065_harness_eval_gate", action: MigrationAction::Sql(MIGRATION_065) },
    Migration { name: "066_harness_multi_engine_arena", action: MigrationAction::Sql(MIGRATION_066) },
    Migration { name: "067_worktree_review_inbox", action: MigrationAction::Sql(MIGRATION_067) },
    Migration { name: "068_incident_pipeline", action: MigrationAction::Sql(MIGRATION_068) },
    Migration { name: "069_worktree_inbox_autonomy", action: MigrationAction::Sql(MIGRATION_069) },
    Migration { name: "070_worktree_inbox_pr_loop", action: MigrationAction::Sql(MIGRATION_070) },
    Migration { name: "071_worktree_preview_e2e", action: MigrationAction::Sql(MIGRATION_071) },
    Migration { name: "072_worktree_autonomy_policy", action: MigrationAction::Sql(MIGRATION_072) },
    Migration { name: "073_worktree_triggers_and_dag", action: MigrationAction::Sql(MIGRATION_073) },
    Migration { name: "074_bot_studio_orchestration", action: MigrationAction::Sql(MIGRATION_074) },
    Migration { name: "075_a2a_protocol", action: MigrationAction::Sql(MIGRATION_075) },
    Migration { name: "076_a2a_enhancements", action: MigrationAction::Sql(MIGRATION_076) },
    Migration { name: "077_performance_indexes_v2", action: MigrationAction::Sql(MIGRATION_077) },
    Migration { name: "078_computer_use_hybrid", action: MigrationAction::Sql(MIGRATION_078) },
    Migration { name: "079_bot_teams", action: MigrationAction::Sql(MIGRATION_079) },
    Migration { name: "080_bot_team_leader", action: MigrationAction::Sql(MIGRATION_080) },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseProjectRow {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub icon_display_name: Option<String>,
    pub icon_color: Option<String>,
    pub repository_ids: Vec<i64>,
    pub root_path: String,
    pub sdd_mode: String,
    pub main_agent: Option<String>,
    pub open_app_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseEmployeeRow {
    pub id: String,
    pub name: String,
    pub agent_type: String,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub display_order: i64,
    pub repository_ids: Vec<i64>,
    pub project_ids: Vec<String>,
    pub execution_engine: String,
    pub default_instruction: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseEmployeeTaskCountRow {
    pub employee_id: String,
    pub task_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseWorkflowTemplateRow {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub stage_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseWorkflowStageRow {
    pub id: String,
    pub workflow_id: String,
    pub name: String,
    pub stage_order: i64,
    pub pass_rule: String,
    pub reject_rule: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseStageAssigneeRow {
    pub id: String,
    pub stage_id: String,
    pub employee_id: String,
    pub required_count: i64,
    pub is_required: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WiseWorkflowGraphRow {
    pub workflow_id: String,
    pub version: i64,
    pub graph_json: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct WiseDb(pub Mutex<Connection>);

/// A panic while holding the connection must not turn every later query into
/// a permanent "lock poisoned" error. The connection itself stays valid; only a
/// transaction left open by the panicking thread needs to be rolled back.
pub fn lock_conn(db: &Mutex<Connection>) -> MutexGuard<'_, Connection> {
    match db.lock() {
        Ok(guard) => guard,
        Err(poisoned) => {
            let guard = poisoned.into_inner();
            db.clear_poison();
            if !guard.is_autocommit() {
                if let Err(e) = guard.execute_batch("ROLLBACK") {
                    eprintln!("[wise_db] rollback after poisoned lock failed: {e}");
                }
            }
            guard
        }
    }
}

impl WiseDb {
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        lock_conn(&self.0)
    }

    pub fn open() -> Result<Self, String> {
        let dir = crate::wise_dir()?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path: PathBuf = dir.join("wise.db");
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA mmap_size = 67108864;
             PRAGMA cache_size = -16384;
             PRAGMA temp_store = MEMORY;",
        )
        .map_err(|e| e.to_string())?;
        conn.set_prepared_statement_cache_capacity(128);
        run_migrations(&conn)?;
        Ok(Self(Mutex::new(conn)))
    }

    /// 定期触发轻量的 WAL PASSIVE checkpoint 与页缓存收缩，防止长运行后 SQLite 占用的 RSS 与 WAL 文件持续膨胀。
    pub(crate) fn periodic_memory_maintenance(&self) -> Result<(), String> {
        let g = self.conn();
        g.execute_batch(
            "PRAGMA wal_checkpoint(PASSIVE);
             PRAGMA shrink_memory;",
        )
        .map_err(|e| e.to_string())
    }

    pub fn unread_total(&self) -> Result<i64, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached("SELECT COUNT(*) FROM messages WHERE read_at IS NULL")
            .map_err(|e| e.to_string())?;
        let n: i64 = stmt.query_row([], |row| row.get(0)).map_err(|e| e.to_string())?;
        Ok(n)
    }

    pub fn mascot_position_opt(&self) -> Result<Option<(i32, i32)>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached("SELECT window_x, window_y FROM mascot_prefs WHERE id = 1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let x: Option<i32> = row.get(0).map_err(|e| e.to_string())?;
            let y: Option<i32> = row.get(1).map_err(|e| e.to_string())?;
            return Ok(match (x, y) {
                (Some(x), Some(y)) => Some((x, y)),
                _ => None,
            });
        }
        Ok(None)
    }

    pub fn save_mascot_position(&self, x: i32, y: i32) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "UPDATE mascot_prefs SET window_x = ?1, window_y = ?2 WHERE id = 1",
            params![x, y],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_mascot_visible_pref(&self, visible: bool) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "UPDATE mascot_prefs SET visible = ?1 WHERE id = 1",
            params![if visible { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn mascot_visible_pref(&self) -> Result<bool, String> {
        let g = self.conn();
        let v: i64 = g
            .query_row("SELECT visible FROM mascot_prefs WHERE id = 1", [], |row| {
                row.get(0)
            })
            .map_err(|e| e.to_string())?;
        Ok(v != 0)
    }

    /// 返回是否新插入一行（`server_msg_id` 重复时为 false）。
    pub fn ingest_inbound(
        &self,
        conversation_id: &str,
        body: &str,
        server_msg_id: Option<&str>,
    ) -> Result<bool, String> {
        let g = self.conn();
        let id = uuid::Uuid::new_v4().to_string();
        if let Some(sid) = server_msg_id {
            let n = g
                .execute(
                    "INSERT OR IGNORE INTO messages (id, conversation_id, direction, server_msg_id, body)
                     VALUES (?1, ?2, 'inbound', ?3, ?4)",
                    params![id, conversation_id, sid, body],
                )
                .map_err(|e| e.to_string())?;
            return Ok(n > 0);
        }
        g.execute(
            "INSERT INTO messages (id, conversation_id, direction, server_msg_id, body)
                 VALUES (?1, ?2, 'inbound', NULL, ?3)",
            params![id, conversation_id, body],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    pub fn mascot_toast_merge_ms(&self) -> Result<u64, String> {
        let g = self.conn();
        let v: i64 = g
            .query_row(
                "SELECT COALESCE(toast_merge_ms, 80) FROM mascot_prefs WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(v.max(0) as u64)
    }

    /// 当前处于勿扰窗口内则返回 true（仅用于抑制气泡，不阻止入库）。
    pub fn mascot_dnd_active(&self) -> Result<bool, String> {
        let g = self.conn();
        let until: Option<i64> = g
            .query_row(
                "SELECT dnd_until_ms FROM mascot_prefs WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let Some(u) = until else {
            return Ok(false);
        };
        let now = unix_now_ms();
        Ok(now < u)
    }

    pub fn mark_all_read(&self) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "UPDATE messages SET read_at = datetime('now') WHERE read_at IS NULL",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 将单条入站消息标为已读（`id` 为 `messages.id`）。
    pub fn mark_inbound_read_by_id(&self, message_id: &str) -> Result<(), String> {
        let id = message_id.trim();
        if id.is_empty() {
            return Ok(());
        }
        let g = self.conn();
        g.execute(
            "UPDATE messages SET read_at = datetime('now')
             WHERE id = ?1 AND direction = 'inbound' AND read_at IS NULL",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 将直连批量 OMC 写入的入站通知标为已读（按 `server_msg_id` 前缀与 `batch_epoch` 限定，避免误标其它通知）。
    pub fn mark_inbound_read_omc_direct_batch_for_conversations_epoch(
        &self,
        conversation_ids: &[String],
        batch_epoch: i64,
    ) -> Result<u64, String> {
        let epoch = batch_epoch.to_string();
        let g = self.conn();
        in_write_tx(&g, |c| {
            let mut stmt = c
                .prepare(
                    "UPDATE messages SET read_at = datetime('now')
                     WHERE direction = 'inbound' AND read_at IS NULL AND conversation_id = ?1
                     AND server_msg_id IS NOT NULL
                     AND (
                       server_msg_id LIKE ('omc-direct-batch:' || ?2 || ':%')
                       OR server_msg_id LIKE ('omc-direct-batch:cc-inv:' || ?2 || ':%')
                     )",
                )
                .map_err(|e| e.to_string())?;
            let mut total: u64 = 0;
            for raw in conversation_ids {
                let cid = raw.trim();
                if cid.is_empty() {
                    continue;
                }
                let n = stmt
                    .execute(params![cid, &epoch])
                    .map_err(|e| e.to_string())?;
                total += n as u64;
            }
            Ok(total)
        })
    }

    /// 最近入库的入站消息（桌面通知 / 推送等），用于主窗口通知中心列表。
    pub fn list_inbound_recent(&self, limit: i64) -> Result<Vec<WiseMessageListItem>, String> {
        let lim = limit.clamp(1, 200);
        let g = self.conn();
        let mut stmt = g
            .prepare_cached(
                "SELECT id, conversation_id, body, created_at, read_at
                 FROM messages
                 WHERE direction = 'inbound'
                 ORDER BY created_at DESC
                 LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![lim], |row| {
                Ok(WiseMessageListItem {
                    id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    body: row.get(2)?,
                    created_at: row.get(3)?,
                    read_at: row.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_projects(&self) -> Result<Vec<WiseProjectRow>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached(
                "SELECT id, name, created_at, updated_at, icon_display_name, icon_color,
                        root_path, sdd_mode, main_agent, open_app_id
                 FROM projects
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<_> = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);

        // 单次批量读取全部项目-仓库关联并按 project_id 分组，消除 list_projects 的 N+1 查询。
        let mut repos_by_project: std::collections::HashMap<String, Vec<i64>> =
            std::collections::HashMap::with_capacity(rows.len());
        if !rows.is_empty() {
            let mut links_stmt = g
                .prepare_cached(
                    "SELECT project_id, repository_id
                     FROM project_repositories
                     ORDER BY project_id ASC, display_order ASC, created_at ASC, repository_id ASC",
                )
                .map_err(|e| e.to_string())?;
            let links = links_stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for link in links {
                let (pid, rid) = link.map_err(|e| e.to_string())?;
                repos_by_project.entry(pid).or_default().push(rid);
            }
        }

        let mut out = Vec::with_capacity(rows.len());
        for (
            id,
            name,
            created_at,
            updated_at,
            icon_display_name,
            icon_color,
            root_path,
            sdd_mode,
            main_agent,
            open_app_id,
        ) in rows
        {
            let repository_ids = repos_by_project.remove(&id).unwrap_or_default();
            out.push(WiseProjectRow {
                id,
                name,
                created_at,
                updated_at,
                icon_display_name,
                icon_color,
                repository_ids,
                root_path,
                sdd_mode,
                main_agent,
                open_app_id,
            });
        }
        Ok(out)
    }

    pub fn list_employees(&self) -> Result<Vec<WiseEmployeeRow>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare(
                "SELECT id, name, agent_type, enabled, created_at, updated_at, display_order, execution_engine, default_instruction
                 FROM employees
                 ORDER BY display_order ASC, created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(WiseEmployeeRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    agent_type: row.get(2)?,
                    enabled: row.get::<_, i64>(3)? != 0,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                    display_order: row.get(6)?,
                    repository_ids: Vec::new(),
                    project_ids: Vec::new(),
                    execution_engine: row.get(7)?,
                    default_instruction: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        let mut repository_ids_by_employee: std::collections::HashMap<String, Vec<i64>> =
            std::collections::HashMap::new();
        let mut rel_stmt = g
            .prepare(
                "SELECT employee_id, repository_id
                 FROM employee_repositories
                 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| e.to_string())?;
        let rel_rows = rel_stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(|e| e.to_string())?;
        for rel in rel_rows {
            let (employee_id, repository_id) = rel.map_err(|e| e.to_string())?;
            repository_ids_by_employee
                .entry(employee_id)
                .or_default()
                .push(repository_id);
        }
        for row in &mut out {
            row.repository_ids = repository_ids_by_employee
                .remove(&row.id)
                .unwrap_or_default();
        }
        Ok(out)
    }

    pub fn create_employee(
        &self,
        id: &str,
        name: &str,
        agent_type: &str,
        enabled: bool,
        now_ms: i64,
        repository_ids: &[i64],
        execution_engine: &str,
        default_instruction: &str,
    ) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO employees (id, name, agent_type, enabled, created_at, updated_at, display_order, execution_engine, default_instruction)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                id,
                name,
                agent_type,
                if enabled { 1 } else { 0 },
                now_ms,
                now_ms,
                now_ms,
                execution_engine,
                default_instruction
            ],
        )
        .map_err(|e| e.to_string())?;
        for repository_id in repository_ids {
            tx.execute(
                "INSERT OR IGNORE INTO employee_repositories (employee_id, repository_id, created_at)
                 VALUES (?1, ?2, ?3)",
                params![id, repository_id, now_ms],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_employee(
        &self,
        id: &str,
        name: &str,
        agent_type: &str,
        enabled: bool,
        now_ms: i64,
        repository_ids: &[i64],
        execution_engine: &str,
        default_instruction: &str,
    ) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;
        let n = tx
            .execute(
                "UPDATE employees
                 SET name = ?1, agent_type = ?2, enabled = ?3, updated_at = ?4, execution_engine = ?5, default_instruction = ?6
                 WHERE id = ?7",
                params![
                    name,
                    agent_type,
                    if enabled { 1 } else { 0 },
                    now_ms,
                    execution_engine,
                    default_instruction,
                    id
                ],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("员工未找到".to_string());
        }
        tx.execute(
            "DELETE FROM employee_repositories WHERE employee_id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        for repository_id in repository_ids {
            tx.execute(
                "INSERT OR IGNORE INTO employee_repositories (employee_id, repository_id, created_at)
                 VALUES (?1, ?2, ?3)",
                params![id, repository_id, now_ms],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_employee(&self, id: &str) -> Result<(), String> {
        let g = self.conn();
        let referenced: i64 = g
            .query_row(
                "SELECT COUNT(*) FROM stage_assignees WHERE employee_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if referenced > 0 {
            return Err("员工已被工作流阶段引用，无法删除".to_string());
        }
        let n = g
            .execute("DELETE FROM employees WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("员工未找到".to_string());
        }
        Ok(())
    }

    pub fn move_employee_display_order(&self, id: &str, direction: &str) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;

        let current: Option<(String, i64)> = tx
            .query_row(
                "SELECT id, display_order FROM employees WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((current_id, current_order)) = current else {
            return Err("员工未找到".to_string());
        };

        let neighbor_sql = if direction == "up" {
            "SELECT id, display_order
             FROM employees
             WHERE display_order < ?1
             ORDER BY display_order DESC
             LIMIT 1"
        } else if direction == "down" {
            "SELECT id, display_order
             FROM employees
             WHERE display_order > ?1
             ORDER BY display_order ASC
             LIMIT 1"
        } else {
            return Err("direction 仅支持 up/down".to_string());
        };

        let neighbor: Option<(String, i64)> = tx
            .query_row(neighbor_sql, params![current_order], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(|e| e.to_string())?;

        let Some((neighbor_id, neighbor_order)) = neighbor else {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(());
        };

        tx.execute(
            "UPDATE employees SET display_order = ?1 WHERE id = ?2",
            params![neighbor_order, current_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE employees SET display_order = ?1 WHERE id = ?2",
            params![current_order, neighbor_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_employee_task_counts(&self) -> Result<Vec<WiseEmployeeTaskCountRow>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare(
                "SELECT e.id, COUNT(DISTINCT d.task_id) AS task_count
                 FROM employees e
                 LEFT JOIN task_stage_decisions d
                   ON d.employee_id = e.id
                  AND d.decision = 'pending'
                 LEFT JOIN tasks t
                   ON t.id = d.task_id
                  AND t.status = 'in_progress'
                 GROUP BY e.id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(WiseEmployeeTaskCountRow {
                    employee_id: row.get(0)?,
                    task_count: row.get(1)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_workflow_templates(&self) -> Result<Vec<WiseWorkflowTemplateRow>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare(
                "SELECT w.id, w.name, w.is_default, COUNT(s.id) AS stage_count, w.created_at, w.updated_at
                 FROM workflows w
                 LEFT JOIN workflow_stages s ON s.workflow_id = w.id
                 GROUP BY w.id
                 ORDER BY w.updated_at DESC, w.created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(WiseWorkflowTemplateRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    is_default: row.get::<_, i64>(2)? != 0,
                    stage_count: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_workflow_stages(
        &self,
        workflow_id: &str,
    ) -> Result<Vec<WiseWorkflowStageRow>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare(
                "SELECT id, workflow_id, name, stage_order, pass_rule, reject_rule
                 FROM workflow_stages
                 WHERE workflow_id = ?1
                 ORDER BY stage_order ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![workflow_id], |row| {
                Ok(WiseWorkflowStageRow {
                    id: row.get(0)?,
                    workflow_id: row.get(1)?,
                    name: row.get(2)?,
                    stage_order: row.get(3)?,
                    pass_rule: row.get(4)?,
                    reject_rule: row.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_stage_assignees(
        &self,
        stage_ids: &[String],
    ) -> Result<Vec<WiseStageAssigneeRow>, String> {
        if stage_ids.is_empty() {
            return Ok(Vec::new());
        }
        let g = self.conn();
        let mut out = Vec::new();
        let mut stmt = g
            .prepare(
                "SELECT id, stage_id, employee_id, required_count, is_required
                 FROM stage_assignees
                 WHERE stage_id = ?1
                 ORDER BY rowid ASC",
            )
            .map_err(|e| e.to_string())?;
        for stage_id in stage_ids {
            let rows = stmt
                .query_map(params![stage_id], |row| {
                    Ok(WiseStageAssigneeRow {
                        id: row.get(0)?,
                        stage_id: row.get(1)?,
                        employee_id: row.get(2)?,
                        required_count: row.get(3)?,
                        is_required: row.get::<_, i64>(4)? != 0,
                    })
                })
                .map_err(|e| e.to_string())?;
            for item in rows {
                out.push(item.map_err(|e| e.to_string())?);
            }
        }
        Ok(out)
    }

    pub fn upsert_workflow_template(
        &self,
        workflow_id: &str,
        name: &str,
        is_default: bool,
        now_ms: i64,
        stages: &[WiseWorkflowStageRow],
        assignees: &[WiseStageAssigneeRow],
    ) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;
        if is_default {
            tx.execute("UPDATE workflows SET is_default = 0", [])
                .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "INSERT INTO workflows (id, name, is_default, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               is_default = excluded.is_default,
               updated_at = excluded.updated_at",
            params![
                workflow_id,
                name,
                if is_default { 1 } else { 0 },
                now_ms,
                now_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM stage_assignees WHERE stage_id IN (SELECT id FROM workflow_stages WHERE workflow_id = ?1)",
            params![workflow_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM workflow_stages WHERE workflow_id = ?1",
            params![workflow_id],
        )
        .map_err(|e| e.to_string())?;
        for stage in stages {
            tx.execute(
                "INSERT INTO workflow_stages (id, workflow_id, name, stage_order, pass_rule, reject_rule)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    stage.id,
                    workflow_id,
                    stage.name,
                    stage.stage_order,
                    stage.pass_rule,
                    stage.reject_rule
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        for assignee in assignees {
            tx.execute(
                "INSERT INTO stage_assignees (id, stage_id, employee_id, required_count, is_required)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    assignee.id,
                    assignee.stage_id,
                    assignee.employee_id,
                    assignee.required_count,
                    if assignee.is_required { 1 } else { 0 }
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_workflow_template(&self, workflow_id: &str) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;
        let in_progress_task_refs: i64 = tx
            .query_row(
                "SELECT COUNT(*)
                 FROM tasks t
                 WHERE t.workflow_id = ?1
                   AND t.status = 'in_progress'
                   AND EXISTS (
                     SELECT 1
                     FROM workflow_stages s
                     JOIN task_stage_decisions d ON d.stage_id = s.id
                     WHERE s.workflow_id = t.workflow_id
                       AND s.stage_order = t.current_stage_index
                       AND d.task_id = t.id
                       AND d.decision = 'pending'
                   )",
                params![workflow_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if in_progress_task_refs > 0 {
            let mut stmt = tx
                .prepare(
                    "SELECT t.title, t.creator
                     FROM tasks t
                     WHERE t.workflow_id = ?1
                       AND t.status = 'in_progress'
                       AND EXISTS (
                         SELECT 1
                         FROM workflow_stages s
                         JOIN task_stage_decisions d ON d.stage_id = s.id
                         WHERE s.workflow_id = t.workflow_id
                           AND s.stage_order = t.current_stage_index
                           AND d.task_id = t.id
                           AND d.decision = 'pending'
                       )
                     ORDER BY t.updated_at DESC
                     LIMIT 3",
                )
                .map_err(|e| e.to_string())?;
            let blocker_rows = stmt
                .query_map(params![workflow_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            let mut blocker_labels = Vec::new();
            for row in blocker_rows {
                let (title, creator) = row.map_err(|e| e.to_string())?;
                blocker_labels.push(format!("{}（创建者：{}）", title, creator));
            }
            if !blocker_labels.is_empty() {
                return Err(format!(
                    "工作流存在 {} 个进行中任务（可能来自其他会话），无法删除。示例任务：{}",
                    in_progress_task_refs,
                    blocker_labels.join("；")
                ));
            }
            return Err(format!(
                "工作流存在 {} 个进行中任务（可能来自其他会话），无法删除",
                in_progress_task_refs
            ));
        }
        tx.execute(
            "DELETE FROM tasks WHERE workflow_id = ?1",
            params![workflow_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM stage_assignees WHERE stage_id IN (SELECT id FROM workflow_stages WHERE workflow_id = ?1)",
            params![workflow_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM workflow_stages WHERE workflow_id = ?1",
            params![workflow_id],
        )
        .map_err(|e| e.to_string())?;
        let n = tx
            .execute("DELETE FROM workflows WHERE id = ?1", params![workflow_id])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("工作流未找到".to_string());
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn create_project(
        &self,
        id: &str,
        name: &str,
        icon_display_name: Option<&str>,
        icon_color: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, icon_display_name, icon_color)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, name, now_ms, now_ms, icon_display_name, icon_color],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_project_icon_badge(
        &self,
        id: &str,
        icon_display_name: Option<&str>,
        icon_color: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET icon_display_name = ?1, icon_color = ?2, updated_at = ?3 WHERE id = ?4",
                params![icon_display_name, icon_color, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    pub fn update_project_name(&self, id: &str, name: &str, now_ms: i64) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
                params![name, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    pub fn update_project_root_path(
        &self,
        id: &str,
        root_path: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET root_path = ?1, updated_at = ?2 WHERE id = ?3",
                params![root_path, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    pub fn update_project_sdd_mode(
        &self,
        id: &str,
        sdd_mode: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET sdd_mode = ?1, updated_at = ?2 WHERE id = ?3",
                params![sdd_mode, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    pub fn update_project_main_agent(
        &self,
        id: &str,
        main_agent: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET main_agent = ?1, updated_at = ?2 WHERE id = ?3",
                params![main_agent, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    pub fn update_project_open_app_id(
        &self,
        id: &str,
        open_app_id: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        let n = g
            .execute(
                "UPDATE projects SET open_app_id = ?1, updated_at = ?2 WHERE id = ?3",
                params![open_app_id, now_ms, id],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("项目未找到".to_string());
        }
        Ok(())
    }

    /// 删除仓库在 SQLite 中的关联行（员工映射、助手覆盖、代码图谱索引等）。
    /// 全局 `repositories.json` 条目由 `remove_repository_global_impl` 负责。
    pub fn purge_repository_database_refs(&self, repository_id: i64) -> Result<(), String> {
        let g = self.conn();
        in_write_tx(&g, |conn| purge_repository_database_refs_conn(conn, repository_id))
    }

    pub fn delete_project(&self, id: &str) -> Result<(), String> {
        let g = self.conn();
        in_write_tx(&g, |conn| {
            delete_project_scoped_rows_conn(conn, id)?;
            conn.execute(
                "DELETE FROM project_repositories WHERE project_id = ?1",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            let n = conn
                .execute("DELETE FROM projects WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("项目未找到".to_string());
            }
            Ok(())
        })
    }

    pub fn add_repository_to_project(
        &self,
        project_id: &str,
        repository_id: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        in_write_tx(&g, |conn| {
            conn.execute(
                "INSERT OR IGNORE INTO project_repositories (project_id, repository_id, created_at, display_order)
                 SELECT ?1, ?2, ?3,
                        COALESCE((SELECT MAX(pr.display_order) FROM project_repositories pr WHERE pr.project_id = ?1), -1) + 1",
                params![project_id, repository_id, now_ms],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
                params![now_ms, project_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn reorder_project_repositories(
        &self,
        project_id: &str,
        ordered_repository_ids: &[i64],
        now_ms: i64,
    ) -> Result<(), String> {
        let mut g = self.conn();
        let tx = g.transaction().map_err(|e| e.to_string())?;
        let mut stmt = tx
            .prepare(
                "SELECT repository_id
                 FROM project_repositories
                 WHERE project_id = ?1
                 ORDER BY display_order ASC, created_at ASC, repository_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let current: Vec<i64> = stmt
            .query_map(params![project_id], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);

        if current.len() != ordered_repository_ids.len() {
            return Err("仓库数量与项目不一致".to_string());
        }
        let mut a = current.clone();
        let mut b = ordered_repository_ids.to_vec();
        a.sort_unstable();
        b.sort_unstable();
        if a != b {
            return Err("仓库集合与项目不匹配".to_string());
        }

        for (ord, rid) in ordered_repository_ids.iter().enumerate() {
            let n = tx
                .execute(
                    "UPDATE project_repositories
                     SET display_order = ?1
                     WHERE project_id = ?2 AND repository_id = ?3",
                    params![ord as i64, project_id, rid],
                )
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("项目仓库关联未找到".to_string());
            }
        }
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now_ms, project_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn remove_repository_from_project(
        &self,
        project_id: &str,
        repository_id: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        in_write_tx(&g, |conn| {
            conn.execute(
                "DELETE FROM project_repositories WHERE project_id = ?1 AND repository_id = ?2",
                params![project_id, repository_id],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
                params![now_ms, project_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
    }

    pub fn remove_repository_from_all_projects(&self, repository_id: i64) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "DELETE FROM project_repositories WHERE repository_id = ?1",
            params![repository_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 仍关联到任意项目的成员记录数（用于删除项目后判断是否应从全局仓库列表移除）。
    pub fn count_repository_project_links(&self, repository_id: i64) -> Result<i64, String> {
        let g = self.conn();
        let n: i64 = g
            .query_row(
                "SELECT COUNT(*) FROM project_repositories WHERE repository_id = ?1",
                params![repository_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(n)
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached("SELECT value FROM app_settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![key]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let value: String = row.get(0).map_err(|e| e.to_string())?;
            Ok(Some(value))
        } else {
            Ok(None)
        }
    }

    pub fn get_settings_batch(
        &self,
        keys: &[String],
    ) -> Result<std::collections::HashMap<String, Option<String>>, String> {
        let mut out = std::collections::HashMap::with_capacity(keys.len());
        let mut unique: Vec<&str> = Vec::with_capacity(keys.len());
        for key in keys {
            let normalized = key.trim();
            if normalized.is_empty() || out.contains_key(normalized) {
                continue;
            }
            out.insert(normalized.to_string(), None);
            unique.push(normalized);
        }
        if unique.is_empty() {
            return Ok(out);
        }
        let g = self.conn();
        // 单次加锁 + IN (...) 批量查询，避免 N 次锁竞争与 N 次独立查询。
        for chunk in unique.chunks(200) {
            let placeholders = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!("SELECT key, value FROM app_settings WHERE key IN ({placeholders})");
            let mut stmt = g.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(chunk.iter().copied()), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (k, v) = row.map_err(|e| e.to_string())?;
                out.insert(k, Some(v));
            }
        }
        Ok(out)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![key, value])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_setting(&self, key: &str) -> Result<(), String> {
        let g = self.conn();
        let mut stmt = g
            .prepare_cached("DELETE FROM app_settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        stmt.execute(params![key]).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_workflow_run_payload(
        &self,
        workflow_run_id: &str,
        session_id: &str,
        repository_path: &str,
        payload: &str,
        updated_at: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "INSERT INTO workflow_runs (workflow_run_id, session_id, repository_path, payload, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(workflow_run_id)
             DO UPDATE SET
               session_id = excluded.session_id,
               repository_path = excluded.repository_path,
               payload = excluded.payload,
               updated_at = excluded.updated_at",
            params![workflow_run_id, session_id, repository_path, payload, updated_at],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_workflow_run_payload(
        &self,
        workflow_run_id: &str,
    ) -> Result<Option<String>, String> {
        let g = self.conn();
        let payload: Option<String> = g
            .query_row(
                "SELECT payload FROM workflow_runs WHERE workflow_run_id = ?1",
                params![workflow_run_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(payload)
    }

    /// 仅用于「列举运行」等场景：按时间倒序，限制条数，避免全表大 payload 进内存。
    /// 列表所需 stage/status 通过 json_extract 从 payload 就地提取，不读 payload 整列（tasks 可极大）。
    pub fn list_workflow_run_summaries(
        &self,
        limit: i64,
        repository_path: Option<&str>,
        status: Option<&str>,
    ) -> Result<Vec<(String, String, String, i64, Option<String>, Option<String>)>, String> {
        let g = self.conn();
        let cap = limit.clamp(1, 2000);
        // 按是否指定 repository_path 拆开 SQL，避免 `(?2 IS NULL OR repository_path = ?2)`
        // 阻止 SQLite 走 idx_workflow_runs_repo_updated / idx_workflow_runs_updated 索引。
        let mut out = Vec::new();
        let map_row = |row: &rusqlite::Row<'_>| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        };
        if let Some(repo) = repository_path {
            let mut stmt = g
                .prepare_cached(
                    "SELECT workflow_run_id, session_id, repository_path, updated_at,
                            json_extract(payload, '$.currentStage') AS current_stage,
                            json_extract(payload, '$.status') AS status
                     FROM workflow_runs
                     WHERE repository_path = ?2
                       AND (?3 IS NULL OR COALESCE(json_extract(payload, '$.status'), 'running') = ?3)
                     ORDER BY updated_at DESC
                     LIMIT ?1",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cap, repo, status], map_row)
                .map_err(|e| e.to_string())?;
            for item in rows {
                out.push(item.map_err(|e| e.to_string())?);
            }
        } else {
            let mut stmt = g
                .prepare_cached(
                    "SELECT workflow_run_id, session_id, repository_path, updated_at,
                            json_extract(payload, '$.currentStage') AS current_stage,
                            json_extract(payload, '$.status') AS status
                     FROM workflow_runs
                     WHERE (?2 IS NULL OR COALESCE(json_extract(payload, '$.status'), 'running') = ?2)
                     ORDER BY updated_at DESC
                     LIMIT ?1",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cap, status], map_row)
                .map_err(|e| e.to_string())?;
            for item in rows {
                out.push(item.map_err(|e| e.to_string())?);
            }
        }
        Ok(out)
    }

    /// Claude 标签从临时 id 合并为 `session_id` 后，同步工作流库中的会话引用，保证 OMC 批量 / 团队任务与「执行详情」跳转仍可用。
    pub fn migrate_claude_tab_session_references(
        &self,
        from_tab_id: &str,
        to_session_id: &str,
    ) -> Result<(), String> {
        let from = from_tab_id.trim();
        let to = to_session_id.trim();
        if from.is_empty() || to.is_empty() || from == to {
            return Ok(());
        }
        let g = self.conn();
        in_write_tx(&g, |g| Self::migrate_claude_tab_session_references_conn(g, from, to))
    }

    fn migrate_claude_tab_session_references_conn(
        g: &Connection,
        from: &str,
        to: &str,
    ) -> Result<(), String> {
        g.execute(
            "UPDATE tasks SET creator = ?2 WHERE creator = ?1",
            params![from, to],
        )
        .map_err(|e| e.to_string())?;

        let collected: Vec<(String, String, String, i64)> = {
            let mut stmt = g
                .prepare(
                    "SELECT workflow_run_id, repository_path, payload, updated_at FROM workflow_runs WHERE session_id = ?1",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map(params![from], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            mapped
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        for (workflow_run_id, _repository_path, payload, updated_at) in collected {
            let mut v: Value = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("sessionId".to_string(), Value::String(to.to_string()));
            }
            let new_payload = serde_json::to_string(&v).map_err(|e| e.to_string())?;
            g.execute(
                "UPDATE workflow_runs SET session_id = ?1, payload = ?2, updated_at = ?3 WHERE workflow_run_id = ?4",
                params![to, new_payload, updated_at, workflow_run_id],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(())
    }

    pub fn append_workflow_event_payload(
        &self,
        event_id: &str,
        workflow_run_id: &str,
        timestamp: i64,
        payload: &str,
    ) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "INSERT OR IGNORE INTO workflow_events (event_id, workflow_run_id, timestamp, payload)
             VALUES (?1, ?2, ?3, ?4)",
            params![event_id, workflow_run_id, timestamp, payload],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_workflow_event_payloads(
        &self,
        workflow_run_id: &str,
        from: Option<i64>,
        until: Option<i64>,
    ) -> Result<Vec<String>, String> {
        let g = self.conn();
        let mut stmt = g
            .prepare(
                "SELECT payload FROM workflow_events
                 WHERE workflow_run_id = ?1
                   AND (?2 IS NULL OR timestamp >= ?2)
                   AND (?3 IS NULL OR timestamp <= ?3)
                 ORDER BY timestamp ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![workflow_run_id, from, until], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_workflow_graph(
        &self,
        workflow_id: &str,
    ) -> Result<Option<WiseWorkflowGraphRow>, String> {
        let g = self.conn();
        let row = g
            .query_row(
                "SELECT workflow_id, version, graph_json, status, created_at, updated_at
                 FROM workflow_graphs
                 WHERE workflow_id = ?1",
                params![workflow_id],
                |row| {
                    Ok(WiseWorkflowGraphRow {
                        workflow_id: row.get(0)?,
                        version: row.get(1)?,
                        graph_json: row.get(2)?,
                        status: row.get(3)?,
                        created_at: row.get(4)?,
                        updated_at: row.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(row)
    }

    pub fn upsert_workflow_graph(
        &self,
        workflow_id: &str,
        version: i64,
        graph_json: &str,
        status: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let g = self.conn();
        g.execute(
            "INSERT INTO workflow_graphs (workflow_id, version, graph_json, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(workflow_id)
             DO UPDATE SET
               version = excluded.version,
               graph_json = excluded.graph_json,
               status = excluded.status,
               updated_at = excluded.updated_at",
            params![workflow_id, version, graph_json, status, now_ms],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn open_migrated_test_connection() -> Connection {
    let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .expect("foreign keys pragma");
    run_migrations(&conn).expect("migrations succeed");
    conn
}

fn run_migrations(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
            name TEXT PRIMARY KEY NOT NULL,
            applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        );",
    )
    .map_err(|e| e.to_string())?;

    let mut applied: std::collections::HashSet<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM _migrations")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut set = std::collections::HashSet::new();
        for row in rows {
            set.insert(row.map_err(|e| e.to_string())?);
        }
        set
    };

    for migration in MIGRATIONS {
        if !applied.contains(migration.name) {
            apply_and_record_migration(conn, migration)
                .map_err(|e| format!("migration {} failed: {e}", migration.name))?;
            applied.insert(migration.name.to_string());
        }
    }

    Ok(())
}

/// SQL and its `_migrations` row commit together, so a crash or error mid-way
/// cannot leave a half-applied migration that is retried on a dirty schema.
/// `PRAGMA foreign_keys` is a no-op inside a transaction, so migrations that
/// toggle it keep running in autocommit mode.
fn apply_and_record_migration(conn: &Connection, migration: &Migration) -> Result<(), String> {
    let transactional = !matches!(
        migration.action,
        MigrationAction::Sql(sql) if sql.to_ascii_uppercase().contains("PRAGMA FOREIGN_KEYS")
    );
    let apply = |conn: &Connection| {
        apply_migration(conn, migration)?;
        conn.execute(
            "INSERT INTO _migrations (name) VALUES (?1)",
            params![migration.name],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    };
    if transactional {
        in_write_tx(conn, apply)
    } else {
        apply(conn)
    }
}

/// Runs `f` atomically. Joins the caller's transaction when one is already
/// open (e.g. a seed migration), otherwise opens its own.
pub(crate) fn in_write_tx<T>(
    conn: &Connection,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    if !conn.is_autocommit() {
        return f(conn);
    }
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| e.to_string())?;
    let result = f(conn);
    let end = if result.is_ok() { "COMMIT" } else { "ROLLBACK" };
    if let Err(e) = conn.execute_batch(end) {
        if result.is_ok() {
            let _ = conn.execute_batch("ROLLBACK");
        }
        return Err(result.err().unwrap_or_else(|| e.to_string()));
    }
    result
}

fn apply_migration(conn: &Connection, migration: &Migration) -> Result<(), String> {
    match migration.action {
        MigrationAction::Sql(sql) => conn.execute_batch(sql).map_err(|e| e.to_string()),
        MigrationAction::Seed(seed) => seed(conn),
    }
}

/// 首次迁移时写入「PRD 任务拆分」平台默认提示词（`app_settings`），已存在同名 key 则跳过。
fn seed_platform_split_prompt_default(conn: &Connection) -> Result<(), String> {
    const KEY: &str = "split_prompt_layers:platform_default";
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
            params![KEY],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if n > 0 {
        return Ok(());
    }
    let trimmed = PLATFORM_SPLIT_PROMPT_SEED_JSON.trim();
    serde_json::from_str::<serde_json::Value>(trimmed)
        .map_err(|e| format!("内置 PRD 任务拆分模板 JSON 无效: {}", e))?;
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2)",
        params![KEY, trimmed],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn unix_now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn delete_project_scoped_rows_conn(conn: &Connection, project_id: &str) -> Result<(), String> {
    let project_scope = format!("project:{project_id}");
    conn.execute(
        "DELETE FROM assistant_overrides WHERE scope = ?1",
        params![project_scope],
    )
    .map_err(|e| e.to_string())?;
    for sql in [
        "DELETE FROM workspace_quick_actions WHERE scope_kind = 'project' AND scope_id = ?1",
        "DELETE FROM workspace_todos WHERE scope_kind = 'project' AND scope_id = ?1",
    ] {
        conn.execute(sql, params![project_id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn purge_repository_database_refs_conn(
    conn: &Connection,
    repository_id: i64,
) -> Result<(), String> {
    let repository_scope = format!("repository:{repository_id}");
    conn.execute(
        "DELETE FROM employee_repositories WHERE repository_id = ?1",
        params![repository_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM assistant_overrides WHERE scope = ?1",
        params![repository_scope],
    )
    .map_err(|e| e.to_string())?;
    let scope_id = repository_id.to_string();
    for sql in [
        "DELETE FROM workspace_quick_actions WHERE scope_kind = 'repository' AND scope_id = ?1",
        "DELETE FROM workspace_todos WHERE scope_kind = 'repository' AND scope_id = ?1",
    ] {
        conn.execute(sql, params![scope_id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_registry_preserves_ordered_names() {
        let names: Vec<&str> = MIGRATIONS.iter().map(|migration| migration.name).collect();
        assert_eq!(
            names,
            vec![
                "001_init",
                "002_mascot_prefs_toast",
                "003_projects_and_settings",
                "004_prd_task_split_results",
                "005_platform_split_prompt_default",
                "006_workflow_store",
                "007_employee_workflow",
                "008_employee_repository_mapping",
                "009_employee_display_order",
                "010_workflow_graph",
                "011_task_event_acceptance_idempotency",
                "012_prd_executable_tasks",
                "013_project_icon_badge",
                "014_project_repository_display_order",
                "015_project_prd_scope",
                "016_project_trellis_root",
                "017_code_knowledge_graph",
                "018_code_knowledge_graph_relax_checks",
                "019_code_knowledge_graph_indexing_current_file",
                "020_mission_control",
                "021_mission_control_planning_evidence",
                "022_trellis_runtime",
                "023_agent_custom",
                "024_skills_external_path",
                "025_mcp_server",
                "026_assistant_custom",
                "027_assistant_id",
                "028_assistant_overrides",
                "029_migrate_prompt_layers_into_assistant_overrides",
                "030_employee_execution_engine",
                "031_workspace_inspector",
                "032_migrate_workspace_inspector_from_app_settings",
                "033_workspace_todos",
                "034_execution_environment_dispatch",
                "035_workspace_quick_actions_pinned",
                "036_project_open_app_id",
                "037_assistant_custom_entry",
                "038_assistant_hidden",
                "039_workspace_quick_actions_pinned_repair",
                "040_employee_default_instruction",
                "041_drop_code_knowledge_graph",
                "042_drop_workspace_memos",
                "043_drop_trellis_mission_prd",
                "044_session_feedback_loop",
                "045_task_events_index",
                "046_tasks_workflow_index",
                "047_workspace_todos_global_scope",
                "048_workspace_todos_global_seed",
                "049_workspace_global_memo",
                "050_terminal_quick_commands",
                "051_terminal_quick_commands_seed",
                "052_workspace_quick_actions_category",
                "053_assistant_custom_script_file",
                "054_collaboration",
                "055_agent_groups",
                "056_agent_groups_runtime",
                "057_global_agent_automation",
                "058_agent_immediate_use",
                "059_workspace_todos_quadrant",
                "060_harness_evolution",
                "061_bot_workbench",
                "062_performance_indexes",
                "063_harness_verification_gate",
                "064_harness_skill_telemetry_and_compiler",
                "065_harness_eval_gate",
                "066_harness_multi_engine_arena",
                "067_worktree_review_inbox",
                "068_incident_pipeline",
                "069_worktree_inbox_autonomy",
                "070_worktree_inbox_pr_loop",
                "071_worktree_preview_e2e",
                "072_worktree_autonomy_policy",
                "073_worktree_triggers_and_dag",
                "074_bot_studio_orchestration",
                "075_a2a_protocol",
                "076_a2a_enhancements",
                "077_performance_indexes_v2",
                "078_computer_use_hybrid",
                "079_bot_teams",
                "080_bot_team_leader",
            ]
        );
    }

    #[test]
    fn lock_conn_recovers_poisoned_lock_and_rolls_back_open_transaction() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        conn.execute_batch("CREATE TABLE t (v INTEGER);")
            .expect("create table");
        let db = std::sync::Arc::new(WiseDb(Mutex::new(conn)));

        let db2 = db.clone();
        let joined = std::thread::spawn(move || {
            let g = db2.conn();
            g.execute_batch("BEGIN; INSERT INTO t (v) VALUES (1);")
                .expect("begin + insert");
            panic!("simulated panic while holding db lock");
        })
        .join();
        assert!(joined.is_err());
        assert!(db.0.is_poisoned());

        let g = db.conn();
        assert!(g.is_autocommit(), "dangling transaction rolled back");
        let n: i64 = g
            .query_row("SELECT COUNT(*) FROM t", [], |row| row.get(0))
            .expect("query after recovery");
        assert_eq!(n, 0);
        g.execute("INSERT INTO t (v) VALUES (2)", [])
            .expect("writes work after recovery");
        drop(g);
        assert!(!db.0.is_poisoned());
    }

    #[test]
    fn in_write_tx_rolls_back_on_error_and_joins_outer_transaction() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        conn.execute_batch("CREATE TABLE t (v INTEGER);")
            .expect("create table");
        let count = |conn: &Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM t", [], |row| row.get(0))
                .expect("count")
        };

        let failed: Result<(), String> = in_write_tx(&conn, |c| {
            c.execute("INSERT INTO t (v) VALUES (1)", [])
                .map_err(|e| e.to_string())?;
            Err("second write failed".into())
        });
        assert!(failed.is_err());
        assert!(conn.is_autocommit());
        assert_eq!(count(&conn), 0, "partial write rolled back");

        conn.execute_batch("BEGIN").expect("outer begin");
        in_write_tx(&conn, |c| {
            c.execute("INSERT INTO t (v) VALUES (2)", [])
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
        .expect("joins outer transaction");
        assert!(!conn.is_autocommit(), "inner call must not commit the outer tx");
        conn.execute_batch("ROLLBACK").expect("outer rollback");
        assert_eq!(count(&conn), 0);
    }

    #[test]
    fn list_employees_groups_repository_ids_per_employee_in_link_order() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        run_migrations(&conn).expect("migrations succeed");
        conn.execute_batch(
            "INSERT INTO employees (id, name, agent_type, enabled, created_at, updated_at, display_order)
               VALUES ('emp-1', 'A', 'claude', 1, 1, 1, 0), ('emp-2', 'B', 'claude', 1, 1, 1, 1);
             INSERT INTO employee_repositories (employee_id, repository_id, created_at)
               VALUES ('emp-1', 42, 20), ('emp-2', 5, 10), ('emp-1', 7, 10);",
        )
        .expect("seed employees");
        let db = WiseDb(Mutex::new(conn));

        let rows = db.list_employees().expect("list employees");
        let ids: Vec<(&str, &[i64])> = rows
            .iter()
            .map(|r| (r.id.as_str(), r.repository_ids.as_slice()))
            .collect();
        assert_eq!(ids, vec![("emp-1", &[7, 42][..]), ("emp-2", &[5][..])]);
    }

    #[test]
    fn migrate_claude_tab_session_references_is_atomic() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        run_migrations(&conn).expect("migrations succeed");
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF;
             INSERT INTO tasks (id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at)
               VALUES ('t1', 't', 'c', 'tab-tmp', 'wf', 0, 'open', 1, 1);
             INSERT INTO workflow_runs (workflow_run_id, session_id, repository_path, payload, updated_at)
               VALUES ('r1', 'tab-tmp', '/repo', '{\"sessionId\":\"tab-tmp\"}', 1),
                      ('r2', 'tab-tmp', '/repo', 'not json', 2);",
        )
        .expect("seed rows");
        let db = WiseDb(Mutex::new(conn));

        assert!(db
            .migrate_claude_tab_session_references("tab-tmp", "sess-1")
            .is_err());
        let g = db.conn();
        assert!(g.is_autocommit());
        let creator: String = g
            .query_row("SELECT creator FROM tasks WHERE id = 't1'", [], |r| r.get(0))
            .expect("task creator");
        assert_eq!(creator, "tab-tmp", "task update rolled back with failed run");
        let moved: i64 = g
            .query_row(
                "SELECT COUNT(*) FROM workflow_runs WHERE session_id = 'sess-1'",
                [],
                |r| r.get(0),
            )
            .expect("count moved runs");
        assert_eq!(moved, 0);
        g.execute("DELETE FROM workflow_runs WHERE workflow_run_id = 'r2'", [])
            .expect("drop bad run");
        drop(g);

        db.migrate_claude_tab_session_references("tab-tmp", "sess-1")
            .expect("migrates once payloads are valid");
        let payload: String = db
            .conn()
            .query_row(
                "SELECT payload FROM workflow_runs WHERE workflow_run_id = 'r1' AND session_id = 'sess-1'",
                [],
                |r| r.get(0),
            )
            .expect("moved run");
        assert!(payload.contains("sess-1"));
    }

    #[test]
    fn run_migrations_drops_trellis_mission_prd_tables() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        run_migrations(&conn).expect("migrations succeed");

        for table in [
            "mission_runs",
            "mission_events",
            "mission_agent_assignments",
            "mission_reassign_previews",
            "mission_session_bindings",
            "mission_instructions",
            "mission_agent_commands",
            "mission_evidence",
            "trellis_runtime_events",
            "trellis_agent_runs",
            "trellis_spec_revisions",
            "trellis_workspace_snapshots",
            "project_prd_employees",
            "project_prd_workflows",
            "prd_executable_tasks",
            "prd_task_split_results",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .expect("sqlite_master query succeeds");
            assert_eq!(count, 0, "{table} should be dropped by migration 043");
        }
    }

    #[test]
    fn run_migrations_drops_code_knowledge_graph_tables() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        run_migrations(&conn).expect("migrations succeed");

        for table in ["graph_nodes", "graph_edges", "graph_index_meta"] {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .expect("sqlite_master query succeeds");
            assert_eq!(count, 0, "{table} should be dropped by migration 041");
        }
    }

    #[test]
    fn run_migrations_applies_all_entries_and_is_idempotent() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");

        run_migrations(&conn).expect("first migration run succeeds");
        run_migrations(&conn).expect("second migration run is idempotent");

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM _migrations", [], |row| row.get(0))
            .expect("migration rows can be counted");
        assert_eq!(count, MIGRATIONS.len() as i64);

        let stored_names: Vec<String> = conn
            .prepare("SELECT name FROM _migrations ORDER BY name ASC")
            .expect("migration query prepares")
            .query_map([], |row| row.get::<_, String>(0))
            .expect("migration query runs")
            .collect::<Result<Vec<_>, _>>()
            .expect("migration names collect");
        assert_eq!(
            stored_names,
            MIGRATIONS
                .iter()
                .map(|migration| migration.name.to_string())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn run_migrations_removes_split_prompt_settings() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");

        run_migrations(&conn).expect("migrations succeed");

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM app_settings WHERE key = 'split_prompt_layers:platform_default'",
                [],
                |row| row.get(0),
            )
            .expect("setting count query succeeds");
        assert_eq!(count, 0);
    }

    #[test]
    fn periodic_memory_maintenance_succeeds_on_open_connection() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        let db = WiseDb(Mutex::new(conn));
        db.periodic_memory_maintenance()
            .expect("periodic memory maintenance succeeds");
    }

    #[test]
    fn delete_project_removes_links_and_purges_orphan_repository_database_refs() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("foreign keys on");
        run_migrations(&conn).expect("migrations succeed");

        let now = unix_now_ms();
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('ws-a', 'A', ?1, ?1)",
            params![now],
        )
        .expect("insert project");
        conn.execute(
            "INSERT INTO project_repositories (project_id, repository_id, created_at, display_order)
             VALUES ('ws-a', 42, ?1, 0)",
            params![now],
        )
        .expect("link repository");
        conn.execute(
            "INSERT INTO employees (id, name, agent_type, enabled, created_at, updated_at, display_order)
             VALUES ('emp-1', 'E', 'claude', 1, ?1, ?1, 0)",
            params![now],
        )
        .expect("insert employee");
        conn.execute(
            "INSERT INTO employee_repositories (employee_id, repository_id, created_at)
             VALUES ('emp-1', 42, ?1)",
            params![now],
        )
        .expect("link employee repository");
        conn.execute(
            "INSERT INTO assistant_overrides (assistant_id, scope, prompt_layers_json, updated_at)
             VALUES ('builtin:prd-split', 'repository:42', '{}', ?1)",
            params![now],
        )
        .expect("insert repository override");

        delete_project_scoped_rows_conn(&conn, "ws-a").expect("delete scoped rows");
        conn.execute(
            "DELETE FROM project_repositories WHERE project_id = 'ws-a'",
            [],
        )
        .expect("unlink repositories");
        conn.execute("DELETE FROM projects WHERE id = 'ws-a'", [])
            .expect("delete project");

        let link_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM project_repositories WHERE project_id = 'ws-a'",
                [],
                |row| row.get(0),
            )
            .expect("count project links");
        assert_eq!(link_count, 0);

        purge_repository_database_refs_conn(&conn, 42).expect("purge repository refs");

        let employee_repo_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM employee_repositories WHERE repository_id = 42",
                [],
                |row| row.get(0),
            )
            .expect("count employee repository links");
        assert_eq!(employee_repo_count, 0);

        let override_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM assistant_overrides WHERE scope = 'repository:42'",
                [],
                |row| row.get(0),
            )
            .expect("count repository overrides");
        assert_eq!(override_count, 0);
    }
}
