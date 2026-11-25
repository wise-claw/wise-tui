//! 串联「感知 → 复现 → 修复 → 回归」全链路闭环：
//! - 感知：接收 Chrome DevTools Monitor 实时异常信号（或手工录入），自动解析 SourceMap 源码位置与操作轨迹并按指纹去重
//! - 复现：HTTP 探活 + 结构化复现清单，关联独立隔离 Worktree 任务
//! - 修复：交由选定编码引擎在隔离 Worktree 内修复并补齐测试
//! - 回归：串联 M1 硬验证门闸 + 目标 URL 复检，产出回归结论并投递异步验收收件箱，支持一键沉淀为 M3 留出集用例

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

use crate::wise_db::{unix_now_ms, WiseDb};

pub const INCIDENT_PIPELINE_CHANGED_EVENT: &str = "wise-incident-pipeline-changed";

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct IngestIncidentSignalInput {
    pub repository_path: String,
    pub source: Option<String>,
    pub kind: String,
    pub title: Option<String>,
    pub message: String,
    pub page_url: Option<String>,
    pub evidence_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateIncidentStageInput {
    pub incident_id: String,
    pub stage: String,
    pub engine: Option<String>,
    pub worktree_task_id: Option<String>,
    pub verification_run_id: Option<String>,
    pub repro_summary: Option<String>,
    pub regression_passed: Option<bool>,
    pub regression_detail: Option<String>,
    pub eval_case_id: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentPipelineRun {
    pub id: String,
    pub repository_path: String,
    pub fingerprint: String,
    pub source: String,
    pub kind: String,
    pub severity: String,
    pub title: String,
    pub message: String,
    pub page_url: Option<String>,
    pub orig_source_location: Option<String>,
    pub trail_text: Option<String>,
    pub evidence_path: Option<String>,
    pub occurrence_count: i64,
    pub stage: String,
    pub engine: Option<String>,
    pub worktree_task_id: Option<String>,
    pub verification_run_id: Option<String>,
    pub repro_summary: Option<String>,
    pub regression_passed: Option<bool>,
    pub regression_detail: Option<String>,
    pub eval_case_id: Option<String>,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub resolved_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IncidentPipelineSummary {
    pub total: i64,
    pub sensed: i64,
    pub active: i64,
    pub ready_for_review: i64,
    pub resolved: i64,
    pub failed: i64,
    pub dismissed: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentUrlProbeResult {
    pub url: String,
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

fn normalize_repo_path(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).to_string()
}

fn normalize_stage(raw: &str) -> &'static str {
    match raw.trim() {
        "sensed" => "sensed",
        "reproducing" => "reproducing",
        "fixing" => "fixing",
        "regressing" => "regressing",
        "ready_for_review" => "ready_for_review",
        "resolved" => "resolved",
        "dismissed" => "dismissed",
        _ => "failed",
    }
}

fn infer_severity(kind: &str) -> &'static str {
    match kind.trim() {
        "page-crash" | "blank-screen" | "synthetic-check" => "critical",
        "console-warning" | "vitals-alert" | "slow-request" | "long-task" => "warning",
        _ => "error",
    }
}

/// 从 Chrome DevTools Monitor 消息中解析 `| orig <src:line:col>` 与 `| trail: ...` 片段。
fn extract_orig_and_trail(message: &str) -> (Option<String>, Option<String>) {
    let orig = message.split("| orig ").nth(1).map(|rest| {
        rest.split(" | ")
            .next()
            .unwrap_or(rest)
            .trim()
            .to_string()
    }).filter(|s| !s.is_empty());

    let trail = message.split("| trail: ").nth(1).map(|rest| {
        rest.split(" | ")
            .next()
            .unwrap_or(rest)
            .trim()
            .to_string()
    }).filter(|s| !s.is_empty());

    (orig, trail)
}

fn build_fingerprint(kind: &str, page_url: Option<&str>, message: &str) -> String {
    let head = message
        .split(" | ")
        .next()
        .unwrap_or(message)
        .trim()
        .chars()
        .take(120)
        .collect::<String>()
        .to_ascii_lowercase();
    let url_part = page_url
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    format!("{}::{}::{}", kind.trim(), url_part, head)
}

const SELECT_COLS: &str = "id, repository_path, fingerprint, source, kind, severity,
    title, message, page_url, orig_source_location, trail_text, evidence_path,
    occurrence_count, stage, engine, worktree_task_id, verification_run_id,
    repro_summary, regression_passed, regression_detail, eval_case_id, error_message,
    created_at, updated_at, resolved_at";

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<IncidentPipelineRun> {
    Ok(IncidentPipelineRun {
        id: r.get(0)?,
        repository_path: r.get(1)?,
        fingerprint: r.get(2)?,
        source: r.get(3)?,
        kind: r.get(4)?,
        severity: r.get(5)?,
        title: r.get(6)?,
        message: r.get(7)?,
        page_url: r.get(8)?,
        orig_source_location: r.get(9)?,
        trail_text: r.get(10)?,
        evidence_path: r.get(11)?,
        occurrence_count: r.get(12)?,
        stage: r.get(13)?,
        engine: r.get(14)?,
        worktree_task_id: r.get(15)?,
        verification_run_id: r.get(16)?,
        repro_summary: r.get(17)?,
        regression_passed: r.get::<_, Option<i64>>(18)?.map(|v| v != 0),
        regression_detail: r.get(19)?,
        eval_case_id: r.get(20)?,
        error_message: r.get(21)?,
        created_at: r.get(22)?,
        updated_at: r.get(23)?,
        resolved_at: r.get(24)?,
    })
}

pub(crate) fn get_incident(conn: &Connection, id: &str) -> Result<IncidentPipelineRun, String> {
    let sql = format!("SELECT {SELECT_COLS} FROM incident_pipeline_runs WHERE id = ?1");
    conn.query_row(&sql, params![id], map_row)
        .optional()
        .map_err(|e| format!("查询异常闭环记录失败: {e}"))?
        .ok_or_else(|| format!("异常闭环记录不存在: {id}"))
}

pub(crate) fn ingest_incident_signal(
    conn: &Connection,
    input: IngestIncidentSignalInput,
) -> Result<IncidentPipelineRun, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let msg = input.message.trim();
    if msg.is_empty() {
        return Err("异常内容不能为空".to_string());
    }
    let kind = {
        let k = input.kind.trim();
        if k.is_empty() { "custom" } else { k }
    };
    let source = input
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("chrome_devtools");
    let page_url = input
        .page_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fingerprint = build_fingerprint(kind, page_url.as_deref(), msg);
    let now = unix_now_ms();

    // 若同指纹且仍处于 sensed 待处理态，则合并计数，避免页面报错风暴刷屏
    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM incident_pipeline_runs
             WHERE repository_path = ?1 AND fingerprint = ?2 AND stage = 'sensed'
             ORDER BY updated_at DESC LIMIT 1",
            params![repo, fingerprint],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("检查重复异常指纹失败: {e}"))?;

    if let Some(id) = existing_id {
        conn.execute(
            "UPDATE incident_pipeline_runs
             SET occurrence_count = occurrence_count + 1,
                 message = ?1,
                 evidence_path = COALESCE(?2, evidence_path),
                 updated_at = ?3
             WHERE id = ?4",
            params![msg, input.evidence_path, now, id],
        )
        .map_err(|e| format!("合并异常频次失败: {e}"))?;
        return get_incident(conn, &id);
    }

    let (orig_loc, trail_text) = extract_orig_and_trail(msg);
    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let head = msg.split(" | ").next().unwrap_or(msg).trim();
            format!("[{kind}] {}", head.chars().take(64).collect::<String>())
        });
    let severity = infer_severity(kind);
    let id = format!("inc_{}", uuid::Uuid::new_v4().simple());

    conn.execute(
        "INSERT INTO incident_pipeline_runs (
            id, repository_path, fingerprint, source, kind, severity,
            title, message, page_url, orig_source_location, trail_text, evidence_path,
            occurrence_count, stage, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, 'sensed', ?13, ?13)",
        params![
            id,
            repo,
            fingerprint,
            source,
            kind,
            severity,
            title,
            msg,
            page_url,
            orig_loc,
            trail_text,
            input.evidence_path,
            now
        ],
    )
    .map_err(|e| format!("写入感知异常失败: {e}"))?;

    get_incident(conn, &id)
}

pub(crate) fn update_incident_stage(
    conn: &Connection,
    input: UpdateIncidentStageInput,
) -> Result<IncidentPipelineRun, String> {
    let stage = normalize_stage(&input.stage);
    let now = unix_now_ms();
    let resolved_at = if matches!(stage, "resolved" | "dismissed") {
        Some(now)
    } else {
        None
    };

    conn.execute(
        "UPDATE incident_pipeline_runs
         SET stage = ?1,
             engine = COALESCE(?2, engine),
             worktree_task_id = COALESCE(?3, worktree_task_id),
             verification_run_id = COALESCE(?4, verification_run_id),
             repro_summary = COALESCE(?5, repro_summary),
             regression_passed = COALESCE(?6, regression_passed),
             regression_detail = COALESCE(?7, regression_detail),
             eval_case_id = COALESCE(?8, eval_case_id),
             error_message = ?9,
             updated_at = ?10,
             resolved_at = COALESCE(?11, resolved_at)
         WHERE id = ?12",
        params![
            stage,
            input.engine,
            input.worktree_task_id,
            input.verification_run_id,
            input.repro_summary,
            input.regression_passed.map(i64::from),
            input.regression_detail,
            input.eval_case_id,
            input.error_message,
            now,
            resolved_at,
            input.incident_id
        ],
    )
    .map_err(|e| format!("更新异常闭环阶段失败: {e}"))?;

    get_incident(conn, &input.incident_id)
}

pub(crate) fn list_incident_runs(
    conn: &Connection,
    repository_path: Option<&str>,
    stage_filter: Option<&str>,
    limit: i64,
) -> Result<Vec<IncidentPipelineRun>, String> {
    let safe_limit = limit.clamp(1, 200);
    let repo = repository_path
        .map(normalize_repo_path)
        .filter(|s| !s.is_empty());
    let stage = stage_filter
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");

    let rows = match (repo.as_deref(), stage) {
        (Some(r), Some(s)) => {
            let sql = format!(
                "SELECT {SELECT_COLS} FROM incident_pipeline_runs
                 WHERE repository_path = ?1 AND stage = ?2
                 ORDER BY updated_at DESC LIMIT ?3"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let out = stmt
                .query_map(params![r, s, safe_limit], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            out
        }
        (Some(r), None) => {
            let sql = format!(
                "SELECT {SELECT_COLS} FROM incident_pipeline_runs
                 WHERE repository_path = ?1
                 ORDER BY updated_at DESC LIMIT ?2"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let out = stmt
                .query_map(params![r, safe_limit], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            out
        }
        (None, Some(s)) => {
            let sql = format!(
                "SELECT {SELECT_COLS} FROM incident_pipeline_runs
                 WHERE stage = ?1
                 ORDER BY updated_at DESC LIMIT ?2"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let out = stmt
                .query_map(params![s, safe_limit], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            out
        }
        (None, None) => {
            let sql = format!(
                "SELECT {SELECT_COLS} FROM incident_pipeline_runs
                 ORDER BY updated_at DESC LIMIT ?1"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let out = stmt
                .query_map(params![safe_limit], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            out
        }
    };
    Ok(rows)
}

pub(crate) fn get_incident_summary(
    conn: &Connection,
    repository_path: Option<&str>,
) -> Result<IncidentPipelineSummary, String> {
    let repo = repository_path
        .map(normalize_repo_path)
        .filter(|s| !s.is_empty());
    let pairs: Vec<(String, i64)> = if let Some(r) = repo {
        let mut stmt = conn
            .prepare_cached(
                "SELECT stage, COUNT(*) FROM incident_pipeline_runs
                 WHERE repository_path = ?1 GROUP BY stage",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![r], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    } else {
        let mut stmt = conn
            .prepare_cached("SELECT stage, COUNT(*) FROM incident_pipeline_runs GROUP BY stage")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    let mut summary = IncidentPipelineSummary::default();
    for (stage, count) in pairs {
        summary.total += count;
        match stage.as_str() {
            "sensed" => summary.sensed += count,
            "reproducing" | "fixing" | "regressing" => summary.active += count,
            "ready_for_review" => summary.ready_for_review += count,
            "resolved" => summary.resolved += count,
            "failed" => summary.failed += count,
            "dismissed" => summary.dismissed += count,
            _ => {}
        }
    }
    Ok(summary)
}

async fn run_db<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let state = app.state::<WiseDb>();
        let conn = state.conn();
        f(&conn)
    })
    .await
    .map_err(|e| format!("感知修复闭环后台任务异常: {e}"))?
}

fn emit_changed(app: &AppHandle, repository_path: &str) {
    let _ = app.emit(
        INCIDENT_PIPELINE_CHANGED_EVENT,
        json!({ "repositoryPath": normalize_repo_path(repository_path) }),
    );
}

#[tauri::command]
pub(crate) async fn incident_ingest_signal(
    app: AppHandle,
    input: IngestIncidentSignalInput,
) -> Result<IncidentPipelineRun, String> {
    let repo = input.repository_path.clone();
    let run = run_db(&app, move |conn| ingest_incident_signal(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(run)
}

#[tauri::command]
pub(crate) async fn incident_list_runs(
    app: AppHandle,
    repository_path: Option<String>,
    stage_filter: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<IncidentPipelineRun>, String> {
    run_db(&app, move |conn| {
        list_incident_runs(
            conn,
            repository_path.as_deref(),
            stage_filter.as_deref(),
            limit.unwrap_or(80),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn incident_get_summary(
    app: AppHandle,
    repository_path: Option<String>,
) -> Result<IncidentPipelineSummary, String> {
    run_db(&app, move |conn| {
        get_incident_summary(conn, repository_path.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn incident_update_stage(
    app: AppHandle,
    input: UpdateIncidentStageInput,
) -> Result<IncidentPipelineRun, String> {
    let run = run_db(&app, move |conn| update_incident_stage(conn, input)).await?;
    emit_changed(&app, &run.repository_path);
    Ok(run)
}

#[tauri::command]
pub(crate) async fn incident_probe_url(url: String) -> Result<IncidentUrlProbeResult, String> {
    let target = url.trim().to_string();
    if !(target.starts_with("http://") || target.starts_with("https://")) {
        return Err("探测 URL 必须以 http:// 或 https:// 开头".to_string());
    }
    let started = Instant::now();
    match crate::chrome_devtools_monitor::probe_synthetic_url(&target).await {
        Ok(status_code) => Ok(IncidentUrlProbeResult {
            url: target,
            ok: status_code < 400,
            status_code: Some(status_code),
            latency_ms: started.elapsed().as_millis() as u64,
            error: if status_code >= 400 {
                Some(format!("HTTP {status_code}"))
            } else {
                None
            },
        }),
        Err(err) => Ok(IncidentUrlProbeResult {
            url: target,
            ok: false,
            status_code: None,
            latency_ms: started.elapsed().as_millis() as u64,
            error: Some(err),
        }),
    }
}

#[tauri::command]
pub(crate) async fn incident_dismiss_run(
    app: AppHandle,
    incident_id: String,
) -> Result<IncidentPipelineRun, String> {
    let run = run_db(&app, move |conn| {
        update_incident_stage(
            conn,
            UpdateIncidentStageInput {
                incident_id,
                stage: "dismissed".to_string(),
                ..Default::default()
            },
        )
    })
    .await?;
    emit_changed(&app, &run.repository_path);
    Ok(run)
}

#[tauri::command]
pub(crate) async fn incident_resolve_run(
    app: AppHandle,
    incident_id: String,
) -> Result<IncidentPipelineRun, String> {
    let run = run_db(&app, move |conn| {
        update_incident_stage(
            conn,
            UpdateIncidentStageInput {
                incident_id,
                stage: "resolved".to_string(),
                ..Default::default()
            },
        )
    })
    .await?;
    emit_changed(&app, &run.repository_path);
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;

    #[test]
    fn incident_ingest_extracts_orig_trail_dedups_and_transitions_full_loop() {
        let conn = open_migrated_test_connection();
        let repo = "/tmp/demo-incident-repo";

        let first = ingest_incident_signal(
            &conn,
            IngestIncidentSignalInput {
                repository_path: repo.to_string(),
                source: Some("chrome_devtools".to_string()),
                kind: "page-error".to_string(),
                title: None,
                message: "TypeError: Cannot read properties of undefined | orig src/Checkout.tsx:88:12 | trail: click button#pay > submit form"
                    .to_string(),
                page_url: Some("http://localhost:5173/checkout".to_string()),
                evidence_path: None,
            },
        )
        .unwrap();
        assert_eq!(first.stage, "sensed");
        assert_eq!(first.occurrence_count, 1);
        assert_eq!(
            first.orig_source_location.as_deref(),
            Some("src/Checkout.tsx:88:12")
        );
        assert_eq!(
            first.trail_text.as_deref(),
            Some("click button#pay > submit form")
        );

        // 同指纹再次上报 -> 去重累加 occurrence_count
        let dup = ingest_incident_signal(
            &conn,
            IngestIncidentSignalInput {
                repository_path: repo.to_string(),
                source: Some("chrome_devtools".to_string()),
                kind: "page-error".to_string(),
                title: None,
                message: "TypeError: Cannot read properties of undefined | orig src/Checkout.tsx:88:12 | trail: click button#pay"
                    .to_string(),
                page_url: Some("http://localhost:5173/checkout".to_string()),
                evidence_path: Some("/tmp/shot.jpg".to_string()),
            },
        )
        .unwrap();
        assert_eq!(dup.id, first.id);
        assert_eq!(dup.occurrence_count, 2);
        assert_eq!(dup.evidence_path.as_deref(), Some("/tmp/shot.jpg"));

        // 全链路流转：reproducing -> fixing -> regressing -> ready_for_review -> resolved
        let fixing = update_incident_stage(
            &conn,
            UpdateIncidentStageInput {
                incident_id: first.id.clone(),
                stage: "fixing".to_string(),
                engine: Some("claude".to_string()),
                worktree_task_id: Some("wtbx_demo".to_string()),
                repro_summary: Some("HTTP 200，根因定位于 Checkout.tsx:88".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(fixing.stage, "fixing");

        let ready = update_incident_stage(
            &conn,
            UpdateIncidentStageInput {
                incident_id: first.id.clone(),
                stage: "ready_for_review".to_string(),
                verification_run_id: Some("hvr_demo".to_string()),
                regression_passed: Some(true),
                regression_detail: Some("硬验证通过 + 目标 URL 200".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ready.stage, "ready_for_review");
        assert_eq!(ready.regression_passed, Some(true));

        let resolved = update_incident_stage(
            &conn,
            UpdateIncidentStageInput {
                incident_id: first.id.clone(),
                stage: "resolved".to_string(),
                eval_case_id: Some("heval_1".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resolved.stage, "resolved");
        assert!(resolved.resolved_at.is_some());

        let summary = get_incident_summary(&conn, Some(repo)).unwrap();
        assert_eq!(summary.total, 1);
        assert_eq!(summary.resolved, 1);
    }
}
