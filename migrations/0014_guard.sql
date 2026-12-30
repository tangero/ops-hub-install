-- Samostatný Worker. Bez IP, cest a úplného označení prohlížeče.
CREATE TABLE guard_windows (
  project_id TEXT NOT NULL, plan TEXT NOT NULL, slot INTEGER NOT NULL,
  browser_requests INTEGER NOT NULL CHECK(browser_requests >= 0),
  mode TEXT NOT NULL CHECK(mode IN ('observe','propose','block')),
  counts TEXT NOT NULL CHECK(json_valid(counts)),
  unmet INTEGER NOT NULL CHECK(unmet IN (0,1)),
  ready INTEGER NOT NULL CHECK(ready IN (0,1)),
  brake TEXT NOT NULL,
  PRIMARY KEY (project_id, slot)
);
CREATE INDEX guard_history ON guard_windows (project_id,plan,slot);

-- Potvrzení lze použít jen k odpovídajícímu návrhu z daného webu.
CREATE TABLE guard_approvals (
  project_id TEXT PRIMARY KEY, plan TEXT NOT NULL,
  eligible_at INTEGER NOT NULL, approved_at INTEGER
);
CREATE TABLE guard_rules (
  zone_hash TEXT PRIMARY KEY, project_id TEXT NOT NULL, host TEXT NOT NULL,
  rule_id TEXT NOT NULL, ruleset_id TEXT NOT NULL, revision TEXT NOT NULL,
  body_hash TEXT NOT NULL, permanent TEXT NOT NULL, expires_at INTEGER,
  applied_at INTEGER NOT NULL
);
CREATE TABLE guard_runs (
  zone_hash TEXT PRIMARY KEY, slot INTEGER NOT NULL, taken_at INTEGER NOT NULL
);
CREATE TABLE guard_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, plan TEXT NOT NULL,
  at INTEGER NOT NULL, event TEXT NOT NULL, body_hash TEXT, expires_at INTEGER
);
CREATE INDEX guard_log_project ON guard_log(project_id,at);
