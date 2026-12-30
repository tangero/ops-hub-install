-- Změna účtu nebo rozsahu měření ponechá stará čísla v oddělené řadě.
-- Přechod mezi zdroji není potvrzení, že dřívější problém pominul.
ALTER TABLE projects ADD COLUMN ai_scope TEXT;
UPDATE projects SET ai_scope=url WHERE scope='web' AND url IS NOT NULL;
UPDATE hub_jobs SET last_ok=0 WHERE job='registry';

CREATE TABLE metric_archive (
  project_id TEXT NOT NULL, metric TEXT NOT NULL, day TEXT NOT NULL, value REAL NOT NULL,
  origin TEXT NOT NULL, archived_at TEXT NOT NULL
);
CREATE INDEX metric_archive_key ON metric_archive(project_id,metric,day);
CREATE INDEX metric_archive_date ON metric_archive(day);

CREATE TRIGGER switch_ai_scope AFTER UPDATE OF ai_scope ON projects
WHEN OLD.ai_scope IS NOT NEW.ai_scope AND NEW.scope='web'
BEGIN
  INSERT INTO metric_archive
    SELECT project_id,metric,day,value,coalesce(OLD.ai_scope,'ai'),NEW.updated_at FROM metric_daily
    WHERE project_id=NEW.id AND metric>='ai.' AND metric<'ai/';
  DELETE FROM metric_daily WHERE project_id=NEW.id AND metric>='ai.' AND metric<'ai/';
  DELETE FROM checks_current WHERE project_id=NEW.id AND (source='hub-ai' OR check_id='hub-ai:silent');
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-ai';
  UPDATE hub_jobs SET last_ok=0 WHERE job='ai';
END;

CREATE TRIGGER switch_traffic AFTER UPDATE OF ga4_property,matomo_site_id ON projects
WHEN OLD.ga4_property IS NOT NEW.ga4_property OR OLD.matomo_site_id IS NOT NEW.matomo_site_id
BEGIN
  INSERT INTO metric_archive
    SELECT project_id,metric,day,value,coalesce('ga4:'||OLD.ga4_property,'matomo:'||OLD.matomo_site_id,'traffic'),NEW.updated_at
    FROM metric_daily WHERE project_id=NEW.id AND metric>='traffic.' AND metric<'traffic/';
  DELETE FROM metric_daily WHERE project_id=NEW.id AND metric>='traffic.' AND metric<'traffic/';
  DELETE FROM checks_current WHERE project_id=NEW.id AND
    (source IN ('hub-ga4','hub-matomo') OR check_id IN ('hub-ga4:silent','hub-matomo:silent'));
  DELETE FROM sources WHERE project_id=NEW.id AND source IN ('hub-ga4','hub-matomo');
  UPDATE hub_jobs SET last_ok=0 WHERE job IN ('ga4','matomo');
END;

CREATE TRIGGER switch_search AFTER UPDATE OF gsc_property ON projects
WHEN OLD.gsc_property IS NOT NEW.gsc_property
BEGIN
  INSERT INTO metric_archive
    SELECT project_id,metric,day,value,coalesce('gsc:'||OLD.gsc_property,'gsc'),NEW.updated_at
    FROM metric_daily WHERE project_id=NEW.id AND metric>='gsc.' AND metric<'gsc/';
  DELETE FROM metric_daily WHERE project_id=NEW.id AND metric>='gsc.' AND metric<'gsc/';
  DELETE FROM top_items WHERE project_id=NEW.id;
  DELETE FROM checks_current WHERE project_id=NEW.id AND (source='hub-gsc' OR check_id='hub-gsc:silent');
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-gsc';
  UPDATE hub_jobs SET last_ok=0 WHERE job='gsc';
END;
