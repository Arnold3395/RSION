import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "001_initial",
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

-- 1. Projects
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  project_hash TEXT NOT NULL UNIQUE,
  resolver_type TEXT NOT NULL,
  workspace_root TEXT,
  sub_scope TEXT,
  drift_anchors_json TEXT NOT NULL DEFAULT '{}',
  projection_enabled INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. Sessions (persists Prefix-Cache L0 Lock across daemon restarts)
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  backbone_model TEXT,
  adaptation_level TEXT NOT NULL,
  policy_key_hash TEXT NOT NULL,
  policy_key_json TEXT NOT NULL,
  capability_json TEXT NOT NULL,
  l0_snapshot_text TEXT,
  l0_snapshot_hash TEXT,
  l0_asset_ids_json TEXT NOT NULL DEFAULT '[]',
  l0_tokens INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC);

-- 3. Episodes
CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  backbone_model TEXT,
  policy_key_hash TEXT NOT NULL,
  policy_key_json TEXT NOT NULL,
  friction_score INTEGER NOT NULL DEFAULT 0,
  outcome_status TEXT NOT NULL DEFAULT 'inconclusive',
  outcome_confidence REAL NOT NULL DEFAULT 0.0,
  raw_tokens INTEGER NOT NULL DEFAULT 0,
  saved_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  reflection_state TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_episodes_project_state ON episodes(project_id, reflection_state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(session_id, created_at DESC);

-- 4. Canonical Events (Redacted BEFORE insert!)
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  action_category TEXT,
  error_signature TEXT,
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_episode_seq ON events(episode_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_session_ts ON events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_error_sig ON events(project_id, error_signature) WHERE error_signature IS NOT NULL;

-- 5. External Outcomes (verifiable grounding table for PRD Admission Gate 1)
CREATE TABLE IF NOT EXISTS external_outcomes (
  outcome_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  verifier_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  confidence REAL NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outcomes_episode ON external_outcomes(episode_id, ts DESC);

-- 6. Dual-Layer Assets
CREATE TABLE IF NOT EXISTS assets (
  asset_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL,
  slug TEXT NOT NULL,
  niche_bucket TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  parent_asset_id TEXT,
  policy_key_hash TEXT NOT NULL,
  policy_key_auth_context TEXT NOT NULL,
  policy_key_tier_rank INTEGER NOT NULL,
  policy_key_json TEXT NOT NULL,
  portable_core_json TEXT NOT NULL,
  host_overlays_json TEXT NOT NULL DEFAULT '{}',
  searchable_text TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
  external_evidence_count INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  break_even_ratio REAL NOT NULL DEFAULT 0.0,
  roi_tokens_saved INTEGER NOT NULL DEFAULT 0,
  roi_cost_usd REAL NOT NULL DEFAULT 0.0,
  pinned INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  drift_anchor_snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_hit_at INTEGER,
  UNIQUE(project_id, asset_type, slug)
);
CREATE INDEX IF NOT EXISTS idx_assets_lookup ON assets(project_id, status, policy_key_auth_context, policy_key_tier_rank) WHERE muted = 0;
CREATE INDEX IF NOT EXISTS idx_assets_niche ON assets(project_id, niche_bucket, status);

-- 7a. Standalone FTS5 Index — Latin/Code Porter Stemmer
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  asset_id UNINDEXED,
  project_id UNINDEXED,
  asset_type UNINDEXED,
  title,
  summary,
  searchable_text,
  tokenize = 'porter unicode61'
);

-- 7b. Standalone FTS5 Trigram Index — CJK & Substring Recall
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts_tri USING fts5(
  asset_id UNINDEXED,
  project_id UNINDEXED,
  asset_type UNINDEXED,
  title,
  summary,
  searchable_text,
  tokenize = 'trigram'
);

-- 8. Asset Revisions & Lineage DAG
CREATE TABLE IF NOT EXISTS asset_revisions (
  rev_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
  parent_rev_id TEXT,
  version INTEGER NOT NULL,
  change_reason TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  full_snapshot_json TEXT NOT NULL,
  predecessor_eval_json TEXT NOT NULL DEFAULT '{}',
  admission_report_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(asset_id, version)
);
CREATE INDEX IF NOT EXISTS idx_revisions_asset ON asset_revisions(asset_id, version DESC);

-- 9. Interventions & Coverage Telemetry
CREATE TABLE IF NOT EXISTS interventions (
  intervention_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
  asset_version INTEGER NOT NULL,
  layer TEXT NOT NULL,
  directive_kind TEXT NOT NULL,
  injected_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  followed_ratio REAL,
  coverage_json TEXT,
  outcome_delta REAL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_interventions_asset ON interventions(asset_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_interventions_project_ts ON interventions(project_id, ts DESC);

-- 10. Cloud Cost & ROI Ledger
CREATE TABLE IF NOT EXISTS cost_ledger (
  ledger_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  episode_id TEXT,
  tier TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0.0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cost_ts ON cost_ledger(ts DESC);
CREATE INDEX IF NOT EXISTS idx_cost_project_ts ON cost_ledger(project_id, ts DESC);

-- 11. Persistent Async Consolidation Queue
CREATE TABLE IF NOT EXISTS reflection_jobs (
  job_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_run_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_poll ON reflection_jobs(state, next_run_at ASC);

-- 12. Meta-RSI Slow Outer Loop Policies
CREATE TABLE IF NOT EXISTS meta_policies (
  policy_id TEXT PRIMARY KEY,
  component TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  eval_summary_json TEXT NOT NULL DEFAULT '{}',
  improver_gain REAL NOT NULL DEFAULT 0.0,
  created_at INTEGER NOT NULL,
  UNIQUE(component, version)
);

-- 13. Ephemeral Raw Observation Snapshots
CREATE TABLE IF NOT EXISTS observation_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  raw_text_redacted TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_created ON observation_snapshots(created_at);

-- 14. Proxy Decoration Replay Ledger
CREATE TABLE IF NOT EXISTS proxy_decorations (
  session_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  decorated_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_proxy_decorations_created ON proxy_decorations(created_at);
`
  },
  {
    version: 2,
    name: "002_revision_and_baselines",
    sql: `
ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE assets ADD COLUMN negative_transfer_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS project_baselines (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  niche_bucket TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  avg_tool_calls REAL NOT NULL DEFAULT 0,
  avg_raw_tokens REAL NOT NULL DEFAULT 0,
  fail_rate REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, niche_bucket)
);
`
  },
  {
    version: 3,
    name: "003_workflow_fingerprints_and_cochange",
    sql: `
CREATE TABLE IF NOT EXISTS workflow_fingerprints (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  first_episode_id TEXT NOT NULL,
  last_episode_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS file_cochanges (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  file_a TEXT NOT NULL,
  file_b TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, file_a, file_b)
);
CREATE INDEX IF NOT EXISTS idx_file_cochanges_a ON file_cochanges(project_id, file_a, weight DESC);
CREATE INDEX IF NOT EXISTS idx_file_cochanges_b ON file_cochanges(project_id, file_b, weight DESC);
`
  }
];

export function runMigrations(db: DatabaseSync): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  const applied = new Set(appliedRows.map((r) => Number(r.version)));
  const newlyApplied: number[] = [];

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      db.prepare(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
      ).run(m.version, m.name, Date.now());
      db.exec("COMMIT");
      newlyApplied.push(m.version);
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  return newlyApplied;
}
