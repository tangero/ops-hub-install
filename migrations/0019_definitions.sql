-- Starý obsah bez ověřeného vlastníka nesmí přejít na jiné repo stejného jména.
ALTER TABLE definitions ADD COLUMN owner TEXT;
ALTER TABLE definitions ADD COLUMN stack_at TEXT;
ALTER TABLE definitions ADD COLUMN monitors_at TEXT;
UPDATE definitions SET stack_at=CASE WHEN stack IS NOT NULL THEN checked_at END,
  monitors_at=CASE WHEN monitors IS NOT NULL THEN checked_at END;
UPDATE hub_jobs SET last_ok=0 WHERE job='definitions';

DROP TRIGGER mark_push_definition;
CREATE TRIGGER mark_push_definition AFTER INSERT ON checks_current
WHEN NEW.source NOT LIKE 'hub-%' AND NEW.source<>'hub'
BEGIN
  UPDATE checks_current SET defined=EXISTS (
    SELECT 1 FROM definitions d,json_each(d.monitors) j
    WHERE d.project_id=NEW.project_id AND d.owner IS NOT NULL AND d.monitors_at=d.checked_at
      AND j.value->>'id'=NEW.check_id)
  WHERE project_id=NEW.project_id AND check_id=NEW.check_id;
END;

CREATE TRIGGER reset_definition_source AFTER UPDATE OF repo ON projects WHEN OLD.repo IS NOT NEW.repo
BEGIN
  DELETE FROM checks_current WHERE project_id=NEW.id AND check_id='hub-definitions:silent';
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-definitions';
  UPDATE hub_jobs SET last_ok=0 WHERE job='definitions';
END;
