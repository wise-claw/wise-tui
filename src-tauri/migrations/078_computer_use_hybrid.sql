-- Computer Use Hybrid Architecture (Option C):
-- 1) S4 evolved app skills registry with circuit-breaker health counters
-- 2) Lightweight execution trajectories for distillation & telemetry

CREATE TABLE IF NOT EXISTS computer_use_skills (
    id TEXT PRIMARY KEY NOT NULL,
    app_bundle_id TEXT NOT NULL DEFAULT '',
    skill_name TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'candidate', 'stale', 'disabled')),
    skill_dir TEXT NOT NULL,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_computer_use_skills_app_status
    ON computer_use_skills (app_bundle_id, status);

CREATE TABLE IF NOT EXISTS computer_use_trajectories (
    id TEXT PRIMARY KEY NOT NULL,
    app_bundle_id TEXT NOT NULL DEFAULT '',
    route_tier TEXT NOT NULL DEFAULT 'R3',
    goal TEXT NOT NULL DEFAULT '',
    step_count INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    steps_json TEXT NOT NULL DEFAULT '[]',
    error_summary TEXT,
    distilled_skill_id TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_computer_use_trajectories_app_created
    ON computer_use_trajectories (app_bundle_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_computer_use_trajectories_distill
    ON computer_use_trajectories (success, distilled_skill_id, created_at DESC);
