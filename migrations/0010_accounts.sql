ALTER TABLE projects ADD COLUMN scope TEXT NOT NULL DEFAULT 'web';
CREATE TABLE usage_hourly (
  project_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  hour TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY(project_id,metric,hour)
);
CREATE TABLE account_snapshots (
  project_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  kind TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(project_id,resource,kind)
);
CREATE TABLE account_events (
  project_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  kind TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(project_id,resource,kind,observed_at)
);
