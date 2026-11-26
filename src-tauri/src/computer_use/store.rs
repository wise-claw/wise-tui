//! Persistence, S4 Skill Materialization & Circuit Breaker for Wise Computer Use.

use crate::computer_use::{
    ComputerUseConfig, ComputerUseSkillRecord, ComputerUseTrajectoryRecord, DistillationCandidate,
    CONFIG_SETTING_KEY, ROUTER_SKILL_NAME,
};
use crate::wise_db::{unix_now_ms, WiseDb};
use crate::wise_paths::{wise_dir, write_file_atomic};
use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::PathBuf;

pub fn load_config(db: &WiseDb) -> Result<ComputerUseConfig, String> {
    match db.get_setting(CONFIG_SETTING_KEY)? {
        Some(raw) => serde_json::from_str::<ComputerUseConfig>(&raw)
            .map(ComputerUseConfig::sanitized)
            .map_err(|e| format!("解析桌面控制配置失败：{e}")),
        None => Ok(ComputerUseConfig::default()),
    }
}

pub fn save_config(db: &WiseDb, config: ComputerUseConfig) -> Result<ComputerUseConfig, String> {
    let clean = config.sanitized();
    let json = serde_json::to_string(&clean).map_err(|e| format!("序列化桌面控制配置失败：{e}"))?;
    db.set_setting(CONFIG_SETTING_KEY, &json)?;
    Ok(clean)
}

pub fn computer_use_skills_root() -> Result<PathBuf, String> {
    Ok(wise_dir()?.join("computer-use").join("skills"))
}

pub fn claude_user_skills_root() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    Ok(home.join(".claude").join("skills"))
}

pub fn router_skill_path() -> Result<PathBuf, String> {
    Ok(claude_user_skills_root()?.join(ROUTER_SKILL_NAME).join("SKILL.md"))
}

pub fn sanitize_skill_slug(raw: &str) -> Result<String, String> {
    let slug: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let collapsed = slug
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if collapsed.is_empty() {
        return Err("技能名称不能为空，且需包含字母或数字。".to_string());
    }
    if collapsed.len() > 64 {
        return Err("技能名称长度不能超过 64 个字符。".to_string());
    }
    Ok(collapsed)
}

/// Materializes the built-in Wise Hybrid Router Skill into `~/.claude/skills/wise-computer-use-router/SKILL.md`
/// so Claude Code / DeepSeek Harness automatically follows the fast-to-slow R0-R4 routing hierarchy.
pub fn sync_router_skill(prefer_browser_dom: bool) -> Result<PathBuf, String> {
    let path = router_skill_path()?;
    let browser_rule = if prefer_browser_dom {
        "2. **R1 — Browser DOM (`stagehand-cli`)**: Whenever the target lives inside a web page, ALWAYS prefer Wise's `stagehand-cli` browser DOM automation over desktop screenshot clicking."
    } else {
        "2. **R1 — Browser DOM (optional)**: Prefer browser DOM tools when web selectors are reliable; otherwise fall back to desktop controls."
    };
    let content = format!(
        r#"---
name: {ROUTER_SKILL_NAME}
description: Fast, high-accuracy hybrid computer use routing protocol (R0 Code/CLI -> R1 Browser DOM -> R2 Evolved App Skills -> R3 Cua AX Batch -> R4 Visual Grounding) for Wise desktop sessions.
---

# Wise Hybrid Computer Use Protocol

Follow this strict fast-to-slow routing order whenever automating desktop or application tasks:

1. **R0 — System / Code / AppleScript (< 50ms)**: For files, clipboard, terminal commands, system preferences, Finder, or macOS apps with AppleScript/JXA/URL schemes, execute directly via shell/code without touching the GUI.
{browser_rule}
3. **R2 — Evolved App Skills (Agent S4, < 200ms)**: Call `desktop_list_skills` (or check installed `wise-cu-*` skills) first. If an `active` skill matches the target app and workflow, execute it instead of clicking step-by-step.
4. **R3 — Cua AX Batch (`desktop_inspect` + `desktop_act_batch`)**:
   - Call `desktop_inspect` in lightweight AX-tree mode first (`include_screenshot: false` by default).
   - Batch deterministic multi-step sequences (focus → type → click → wait_for → assert_state) into a **single** `desktop_act_batch` call instead of round-tripping one click per turn.
   - Rely on `cua-driver` background per-PID injection so you do not steal the user's foreground focus.
5. **R4 — Visual Grounding (`desktop_locate_visual`)**: Only when a control is absent from the AX tree (Canvas, Electron custom widgets, icons), call `desktop_locate_visual` on the target window to obtain exact coordinates, then click.
6. **S4 Skill Evolution**: After completing a reusable multi-step desktop workflow (≥ 3 steps) that succeeded cleanly, call `desktop_record_skill` to distill it into a deterministic Skill for future instant reuse.
"#
    );
    write_file_atomic(&path, &content)?;
    Ok(path)
}

#[derive(Debug, Clone)]
pub struct RecordSkillInput {
    pub app_bundle_id: String,
    pub skill_name: String,
    pub display_name: String,
    pub description: String,
    pub instructions_markdown: String,
    pub script_content: Option<String>,
    pub script_filename: Option<String>,
    pub trajectory_id: Option<String>,
}

/// Distills a verified workflow into `~/.wise/computer-use/skills/<slug>/` + `~/.claude/skills/wise-cu-<slug>/SKILL.md`
/// and registers it in SQLite `computer_use_skills`.
pub fn upsert_evolved_skill(
    db: &WiseDb,
    input: RecordSkillInput,
) -> Result<ComputerUseSkillRecord, String> {
    let slug = sanitize_skill_slug(&input.skill_name)?;
    let wise_skill_dir = computer_use_skills_root()?.join(&slug);
    fs::create_dir_all(&wise_skill_dir).map_err(|e| format!("无法创建技能目录：{e}"))?;

    let claude_skill_name = format!("wise-cu-{slug}");
    let skill_md = format!(
        "---\nname: {claude_skill_name}\ndescription: {}\n---\n\n# {}\n\n- Target App: `{}`\n\n{}\n",
        input.description.replace('\n', " ").trim(),
        input.display_name.trim(),
        input.app_bundle_id.trim(),
        input.instructions_markdown.trim()
    );
    write_file_atomic(&wise_skill_dir.join("SKILL.md"), &skill_md)?;

    if let Some(script) = input.script_content.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let filename = input
            .script_filename
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains(".."))
            .unwrap_or("run.sh");
        let script_path = wise_skill_dir.join(filename);
        write_file_atomic(&script_path, script)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755));
        }
    }

    // Mirror SKILL.md into Claude user skills directory so Claude Code discovers it on demand with zero MCP schema bloat.
    let claude_mirror_dir = claude_user_skills_root()?.join(&claude_skill_name);
    write_file_atomic(&claude_mirror_dir.join("SKILL.md"), &skill_md)?;

    let now = unix_now_ms();
    let skill_dir_str = wise_skill_dir.to_string_lossy().to_string();
    let conn = db.conn();
    upsert_skill_row_conn(
        &conn,
        &slug,
        &input.app_bundle_id,
        &input.display_name,
        &input.description,
        &skill_dir_str,
        input.trajectory_id.as_deref(),
        now,
    )
}

pub(crate) fn upsert_skill_row_conn(
    conn: &Connection,
    slug: &str,
    app_bundle_id: &str,
    display_name: &str,
    description: &str,
    skill_dir: &str,
    trajectory_id: Option<&str>,
    now_ms: i64,
) -> Result<ComputerUseSkillRecord, String> {
    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM computer_use_skills WHERE skill_name = ?1",
            params![slug],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let id = existing_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO computer_use_skills (
            id, app_bundle_id, skill_name, display_name, description, status, skill_dir,
            success_count, failure_count, consecutive_failures, avg_duration_ms, last_used_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, 1, 0, 0, 0, ?7, ?7, ?7)
         ON CONFLICT(skill_name) DO UPDATE SET
            app_bundle_id = excluded.app_bundle_id,
            display_name = excluded.display_name,
            description = excluded.description,
            status = 'active',
            skill_dir = excluded.skill_dir,
            consecutive_failures = 0,
            updated_at = excluded.updated_at",
        params![id, app_bundle_id.trim(), slug, display_name.trim(), description.trim(), skill_dir, now_ms],
    )
    .map_err(|e| e.to_string())?;

    if let Some(tid) = trajectory_id.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = conn.execute(
            "UPDATE computer_use_trajectories SET distilled_skill_id = ?1 WHERE id = ?2",
            params![&id, tid],
        );
    }

    get_skill_by_id_conn(conn, &id)?
        .ok_or_else(|| "保存技能后无法读取记录".to_string())
}

pub fn list_skills(db: &WiseDb, app_bundle_id: Option<&str>) -> Result<Vec<ComputerUseSkillRecord>, String> {
    let conn = db.conn();
    list_skills_conn(&conn, app_bundle_id)
}

pub(crate) fn list_skills_conn(
    conn: &Connection,
    app_bundle_id: Option<&str>,
) -> Result<Vec<ComputerUseSkillRecord>, String> {
    let filter = app_bundle_id.map(str::trim).filter(|s| !s.is_empty());
    let mut out = Vec::new();
    let map_row = |row: &rusqlite::Row<'_>| {
        Ok(ComputerUseSkillRecord {
            id: row.get(0)?,
            app_bundle_id: row.get(1)?,
            skill_name: row.get(2)?,
            display_name: row.get(3)?,
            description: row.get(4)?,
            status: row.get(5)?,
            skill_dir: row.get(6)?,
            success_count: row.get(7)?,
            failure_count: row.get(8)?,
            consecutive_failures: row.get(9)?,
            avg_duration_ms: row.get(10)?,
            last_used_at: row.get(11)?,
            created_at: row.get(12)?,
            updated_at: row.get(13)?,
        })
    };
    if let Some(app) = filter {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_bundle_id, skill_name, display_name, description, status, skill_dir,
                        success_count, failure_count, consecutive_failures, avg_duration_ms, last_used_at, created_at, updated_at
                 FROM computer_use_skills
                 WHERE app_bundle_id = ?1 OR app_bundle_id = ''
                 ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'candidate' THEN 1 WHEN 'stale' THEN 2 ELSE 3 END, updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![app], map_row).map_err(|e| e.to_string())?;
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_bundle_id, skill_name, display_name, description, status, skill_dir,
                        success_count, failure_count, consecutive_failures, avg_duration_ms, last_used_at, created_at, updated_at
                 FROM computer_use_skills
                 ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'candidate' THEN 1 WHEN 'stale' THEN 2 ELSE 3 END, updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_row).map_err(|e| e.to_string())?;
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
    }
    Ok(out)
}

fn get_skill_by_id_conn(conn: &Connection, id: &str) -> Result<Option<ComputerUseSkillRecord>, String> {
    conn.query_row(
        "SELECT id, app_bundle_id, skill_name, display_name, description, status, skill_dir,
                success_count, failure_count, consecutive_failures, avg_duration_ms, last_used_at, created_at, updated_at
         FROM computer_use_skills WHERE id = ?1",
        params![id],
        |row| {
            Ok(ComputerUseSkillRecord {
                id: row.get(0)?,
                app_bundle_id: row.get(1)?,
                skill_name: row.get(2)?,
                display_name: row.get(3)?,
                description: row.get(4)?,
                status: row.get(5)?,
                skill_dir: row.get(6)?,
                success_count: row.get(7)?,
                failure_count: row.get(8)?,
                consecutive_failures: row.get(9)?,
                avg_duration_ms: row.get(10)?,
                last_used_at: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Records an execution outcome for an evolved skill and trips the circuit breaker (`stale`)
/// when `consecutive_failures >= threshold`.
pub fn record_skill_outcome_conn(
    conn: &Connection,
    skill_name: &str,
    success: bool,
    duration_ms: i64,
    circuit_breaker_threshold: i64,
    now_ms: i64,
) -> Result<Option<ComputerUseSkillRecord>, String> {
    let existing: Option<(String, i64, i64, i64, i64, String)> = conn
        .query_row(
            "SELECT id, success_count, failure_count, consecutive_failures, avg_duration_ms, status
             FROM computer_use_skills WHERE skill_name = ?1",
            params![skill_name],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((id, succ, fail, consec_fail, avg_dur, status)) = existing else {
        return Ok(None);
    };
    let (next_succ, next_fail, next_consec, next_status) = if success {
        let next_s = if status == "candidate" || status == "stale" {
            "active".to_string()
        } else {
            status
        };
        (succ + 1, fail, 0, next_s)
    } else {
        let next_c = consec_fail + 1;
        let next_s = if next_c >= circuit_breaker_threshold.max(1) && status == "active" {
            "stale".to_string()
        } else {
            status
        };
        (succ, fail + 1, next_c, next_s)
    };
    let total_runs = (next_succ + next_fail).max(1);
    let next_avg = ((avg_dur * (total_runs - 1)) + duration_ms.max(0)) / total_runs;

    conn.execute(
        "UPDATE computer_use_skills
         SET success_count = ?1, failure_count = ?2, consecutive_failures = ?3,
             avg_duration_ms = ?4, status = ?5, last_used_at = ?6, updated_at = ?6
         WHERE id = ?7",
        params![next_succ, next_fail, next_consec, next_avg, next_status, now_ms, &id],
    )
    .map_err(|e| e.to_string())?;

    get_skill_by_id_conn(conn, &id)
}

pub fn set_skill_status(db: &WiseDb, skill_id: &str, status: &str) -> Result<ComputerUseSkillRecord, String> {
    if !matches!(status, "active" | "candidate" | "stale" | "disabled") {
        return Err(format!("不支持的技能状态：{status}"));
    }
    let now = unix_now_ms();
    let conn = db.conn();
    let reset_consec = if status == "active" { 0 } else { -1 };
    let updated = if reset_consec == 0 {
        conn.execute(
            "UPDATE computer_use_skills SET status = ?1, consecutive_failures = 0, updated_at = ?2 WHERE id = ?3",
            params![status, now, skill_id],
        )
    } else {
        conn.execute(
            "UPDATE computer_use_skills SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![status, now, skill_id],
        )
    }
    .map_err(|e| e.to_string())?;
    if updated == 0 {
        return Err("未找到指定技能记录".to_string());
    }
    get_skill_by_id_conn(&conn, skill_id)?.ok_or_else(|| "技能记录读取失败".to_string())
}

pub fn delete_skill(db: &WiseDb, skill_id: &str) -> Result<(), String> {
    let conn = db.conn();
    let record = get_skill_by_id_conn(&conn, skill_id)?;
    conn.execute("DELETE FROM computer_use_skills WHERE id = ?1", params![skill_id])
        .map_err(|e| e.to_string())?;
    if let Some(rec) = record {
        let _ = fs::remove_dir_all(&rec.skill_dir);
        if let Ok(claude_root) = claude_user_skills_root() {
            let _ = fs::remove_dir_all(claude_root.join(format!("wise-cu-{}", rec.skill_name)));
        }
    }
    Ok(())
}

pub fn insert_trajectory(
    db: &WiseDb,
    app_bundle_id: &str,
    route_tier: &str,
    goal: &str,
    step_count: i64,
    success: bool,
    duration_ms: i64,
    steps_json: &str,
    error_summary: Option<&str>,
) -> Result<String, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = unix_now_ms();
    let conn = db.conn();
    conn.execute(
        "INSERT INTO computer_use_trajectories (
            id, app_bundle_id, route_tier, goal, step_count, success, duration_ms, steps_json, error_summary, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            &id,
            app_bundle_id.trim(),
            route_tier.trim(),
            goal.trim(),
            step_count,
            if success { 1 } else { 0 },
            duration_ms.max(0),
            steps_json,
            error_summary,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

pub fn list_trajectories(db: &WiseDb, limit: i64) -> Result<Vec<ComputerUseTrajectoryRecord>, String> {
    let cap = limit.clamp(1, 200);
    let conn = db.conn();
    let mut stmt = conn
        .prepare(
            "SELECT id, app_bundle_id, route_tier, goal, step_count, success, duration_ms, steps_json, error_summary, distilled_skill_id, created_at
             FROM computer_use_trajectories
             ORDER BY created_at DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![cap], |row| {
            Ok(ComputerUseTrajectoryRecord {
                id: row.get(0)?,
                app_bundle_id: row.get(1)?,
                route_tier: row.get(2)?,
                goal: row.get(3)?,
                step_count: row.get(4)?,
                success: row.get::<_, i64>(5)? != 0,
                duration_ms: row.get(6)?,
                steps_json: row.get(7)?,
                error_summary: row.get(8)?,
                distilled_skill_id: row.get(9)?,
                created_at: row.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// Identifies recurring multi-step successful trajectories (>= 3 steps, undistilled)
/// that are prime candidates for S4 skill distillation.
pub fn list_distillation_candidates(db: &WiseDb, limit: i64) -> Result<Vec<DistillationCandidate>, String> {
    let cap = limit.clamp(1, 50);
    let conn = db.conn();
    let mut stmt = conn
        .prepare(
            "SELECT app_bundle_id,
                    MAX(goal) AS sample_goal,
                    COUNT(*) AS run_count,
                    AVG(step_count) AS avg_steps,
                    CAST(AVG(duration_ms) AS INTEGER) AS avg_duration_ms,
                    MAX(id) AS latest_trajectory_id
             FROM computer_use_trajectories
             WHERE success = 1
               AND distilled_skill_id IS NULL
               AND step_count >= 3
             GROUP BY app_bundle_id, goal
             ORDER BY run_count DESC, avg_steps DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![cap], |row| {
            Ok(DistillationCandidate {
                app_bundle_id: row.get(0)?,
                sample_goal: row.get(1)?,
                run_count: row.get(2)?,
                avg_steps: row.get(3)?,
                avg_duration_ms: row.get(4)?,
                latest_trajectory_id: row.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn skill_counts(db: &WiseDb) -> Result<(i64, i64, i64), String> {
    let conn = db.conn();
    let active: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM computer_use_skills WHERE status = 'active'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let stale: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM computer_use_skills WHERE status = 'stale'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let candidates: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM computer_use_trajectories WHERE success = 1 AND distilled_skill_id IS NULL AND step_count >= 3",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    Ok((active, stale, candidates))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;

    #[test]
    fn skill_slug_sanitization_rejects_empty_and_normalizes() {
        assert_eq!(sanitize_skill_slug("Figma Export PNG!").unwrap(), "figma-export-png");
        assert!(sanitize_skill_slug("   ").is_err());
    }

    #[test]
    fn circuit_breaker_marks_skill_stale_after_consecutive_failures_and_recovers() {
        let conn = open_migrated_test_connection();
        let rec = upsert_skill_row_conn(
            &conn,
            "export-report",
            "com.apple.Numbers",
            "导出报表",
            "Export Numbers report",
            "/tmp/skills/export-report",
            None,
            1000,
        )
        .unwrap();
        assert_eq!(rec.status, "active");

        let after_one_fail = record_skill_outcome_conn(&conn, "export-report", false, 300, 2, 2000)
            .unwrap()
            .unwrap();
        assert_eq!(after_one_fail.status, "active");
        assert_eq!(after_one_fail.consecutive_failures, 1);

        let after_two_fails = record_skill_outcome_conn(&conn, "export-report", false, 350, 2, 3000)
            .unwrap()
            .unwrap();
        assert_eq!(after_two_fails.status, "stale");
        assert_eq!(after_two_fails.consecutive_failures, 2);

        let recovered = record_skill_outcome_conn(&conn, "export-report", true, 180, 2, 4000)
            .unwrap()
            .unwrap();
        assert_eq!(recovered.status, "active");
        assert_eq!(recovered.consecutive_failures, 0);
    }

    #[test]
    fn distillation_candidates_detect_recurring_multistep_trajectories_and_clear_once_distilled() {
        use std::sync::Mutex;
        let conn = open_migrated_test_connection();
        let db = WiseDb(Mutex::new(conn));

        let t1 = insert_trajectory(
            &db,
            "com.figma.Desktop",
            "R3",
            "Export selected frame as PNG",
            4,
            true,
            1200,
            "[]",
            None,
        )
        .unwrap();
        let _t2 = insert_trajectory(
            &db,
            "com.figma.Desktop",
            "R3",
            "Export selected frame as PNG",
            5,
            true,
            1400,
            "[]",
            None,
        )
        .unwrap();
        let _short = insert_trajectory(
            &db,
            "com.apple.Finder",
            "R3",
            "Open folder",
            2,
            true,
            200,
            "[]",
            None,
        )
        .unwrap();

        let candidates = list_distillation_candidates(&db, 10).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].app_bundle_id, "com.figma.Desktop");
        assert_eq!(candidates[0].run_count, 2);

        {
            let conn = db.conn();
            upsert_skill_row_conn(
                &conn,
                "figma-export-png",
                "com.figma.Desktop",
                "Figma 导出 PNG",
                "Export selected frame",
                "/tmp/skills/figma-export-png",
                Some(&t1),
                5000,
            )
            .unwrap();
        }
        let (active, stale, pending) = skill_counts(&db).unwrap();
        assert_eq!(active, 1);
        assert_eq!(stale, 0);
        assert_eq!(pending, 1);
    }
}
