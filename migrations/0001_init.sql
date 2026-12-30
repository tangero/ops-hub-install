-- Ops hub, schéma v1 (SPEC §5). Zápisy jen při změně stavu.

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  repo        TEXT,
  level       INTEGER NOT NULL DEFAULT 0,
  tier        TEXT,
  url         TEXT,
  admin_url   TEXT,
  gsc_property TEXT,
  ga4_property TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL
);

CREATE TABLE sources (
  project_id   TEXT NOT NULL,
  source       TEXT NOT NULL,
  interval_min INTEGER NOT NULL,
  last_seen_at TEXT,
  last_error   TEXT,
  PRIMARY KEY (project_id, source)
);

CREATE TABLE checks_current (
  project_id  TEXT NOT NULL,
  check_id    TEXT NOT NULL,
  source      TEXT NOT NULL,
  area        TEXT,
  state       TEXT NOT NULL CHECK (state IN ('ok','warn','fail','unknown')),
  value       REAL,
  unit        TEXT,
  message     TEXT,
  link        TEXT,
  defined     INTEGER NOT NULL DEFAULT 1,
  observed_at TEXT NOT NULL,
  changed_at  TEXT NOT NULL,
  written_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, check_id)
);

CREATE TABLE check_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  check_id   TEXT NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  at         TEXT NOT NULL,
  message    TEXT
);
CREATE INDEX check_events_at ON check_events (at);

CREATE TABLE metric_daily (
  project_id TEXT NOT NULL,
  metric     TEXT NOT NULL,
  day        TEXT NOT NULL,
  value      REAL NOT NULL,
  PRIMARY KEY (project_id, metric, day)
);

CREATE TABLE top_items (
  project_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  week        TEXT NOT NULL,
  rank        INTEGER NOT NULL,
  item        TEXT NOT NULL,
  clicks      INTEGER,
  impressions INTEGER,
  PRIMARY KEY (project_id, kind, week, rank)
);

CREATE TABLE alerts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id       TEXT NOT NULL,
  check_id         TEXT NOT NULL,
  opened_at        TEXT NOT NULL,
  closed_at        TEXT,
  last_notified_at TEXT,
  muted_until      TEXT,
  message          TEXT
);
CREATE UNIQUE INDEX alerts_one_open ON alerts (project_id, check_id) WHERE closed_at IS NULL;

CREATE TABLE push_tokens (
  project_id   TEXT PRIMARY KEY,
  token_sha256 TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL,
  rotated_at   TEXT
);

-- Běhy cronu hubu: poslední běh každé úlohy (ticho samotného hubu je vidět na stránce).
CREATE TABLE hub_jobs (
  job          TEXT PRIMARY KEY,
  last_run_at  TEXT NOT NULL,
  last_ok      INTEGER NOT NULL,
  last_message TEXT
);
