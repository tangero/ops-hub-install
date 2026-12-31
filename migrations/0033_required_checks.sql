-- Každá povinná kontrola má vlastní lhůtu. Bez výslovného požadavku se nic nemění.
CREATE TABLE required_checks (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  check_id TEXT NOT NULL,
  interval_min INTEGER NOT NULL CHECK(interval_min BETWEEN 1 AND 525600),
  since TEXT NOT NULL,
  PRIMARY KEY(project_id,check_id)
);
CREATE TRIGGER required_check_removed AFTER DELETE ON required_checks
BEGIN
  DELETE FROM checks_current WHERE project_id=OLD.project_id AND source=OLD.source
    AND check_id='hub:missing:'||OLD.check_id;
END;
CREATE TRIGGER required_source_removed AFTER DELETE ON sources WHEN OLD.declared=1
BEGIN
  DELETE FROM required_checks WHERE project_id=OLD.project_id AND source=OLD.source;
END;

-- Čas obálky se pro jednotlivé kontroly nepoužije. Opakování stejného stavu
-- bez vlastního času může mít novější údaj v implicit_samples.
CREATE VIEW required_samples AS
SELECT r.project_id,r.source,r.check_id,r.since,r.interval_min,c.state,
       max(coalesce(c.observed_at,''),coalesce(json_extract(s.implicit_samples,'$."'||r.check_id||'"'),'')) AS measured,
       coalesce(s.last_sample_at,s.last_seen_at,s.registered_at) AS source_at,s.interval_min AS source_interval
FROM required_checks r JOIN projects p ON p.id=r.project_id AND p.active=1
JOIN sources s ON s.project_id=r.project_id AND s.source=r.source AND s.declared=1
LEFT JOIN checks_current c ON c.project_id=r.project_id AND c.source=r.source AND c.check_id=r.check_id
WHERE r.source NOT IN (SELECT source FROM paused_sources);
