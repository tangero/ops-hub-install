CREATE TABLE costs (
  period TEXT NOT NULL, -- YYYY-MM v UTC
  service TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '', -- prázdné pro nerozpočítaný náklad účtu
  currency TEXT NOT NULL,
  amount REAL NOT NULL,
  projected REAL,
  measured_at TEXT NOT NULL,
  basis TEXT NOT NULL,
  PRIMARY KEY(period,service,project_id,currency)
);
CREATE TABLE definitions (
  project_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  stack TEXT,
  monitors TEXT,
  complete INTEGER NOT NULL
);
CREATE INDEX top_search_recent ON top_items(project_id,kind,week DESC,rank);

CREATE TRIGGER mark_push_definition AFTER INSERT ON checks_current
WHEN NEW.source NOT LIKE 'hub-%' AND NEW.source<>'hub'
BEGIN
  UPDATE checks_current SET defined=EXISTS (
    SELECT 1 FROM definitions d,json_each(d.monitors) j
    WHERE d.project_id=NEW.project_id AND j.value->>'id'=NEW.check_id)
  WHERE project_id=NEW.project_id AND check_id=NEW.check_id;
END;
CREATE TRIGGER remove_project_definitions AFTER UPDATE OF repo ON projects WHEN OLD.repo IS NOT NEW.repo
BEGIN
  DELETE FROM definitions WHERE project_id=NEW.id;
  UPDATE checks_current SET defined=0 WHERE project_id=NEW.id AND source NOT LIKE 'hub-%' AND source<>'hub';
END;
