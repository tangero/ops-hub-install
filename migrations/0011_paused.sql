-- Odebrání nepovinného klíče není výpadek, ani důkaz, že potíž skončila.
CREATE TABLE paused_sources(source TEXT PRIMARY KEY);
CREATE VIEW enabled_checks AS SELECT c.* FROM checks_current c
 WHERE c.source NOT IN (SELECT source FROM paused_sources)
 AND c.check_id NOT IN (SELECT source||':silent' FROM paused_sources);
CREATE VIEW enabled_findings AS SELECT f.* FROM findings f
 WHERE f.source NOT IN (SELECT source FROM paused_sources)
 AND f.check_id NOT IN (SELECT source||':silent' FROM paused_sources);
CREATE VIEW enabled_alerts AS SELECT a.* FROM alerts a
 WHERE a.check_id NOT IN (SELECT source||':silent' FROM paused_sources)
 AND NOT EXISTS (SELECT 1 FROM findings f JOIN paused_sources s ON s.source=f.source
   WHERE f.project_id=a.project_id AND
     (f.fingerprint='check:'||a.check_id OR (f.kind='advisory' AND 'finding:'||f.id=a.check_id)));
CREATE INDEX usage_time ON usage_hourly(project_id,hour);
CREATE INDEX account_events_time ON account_events(observed_at);
