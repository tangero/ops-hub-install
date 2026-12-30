ALTER TABLE sources ADD COLUMN registered_at TEXT;
ALTER TABLE sources ADD COLUMN first_attempt_at TEXT;
ALTER TABLE sources ADD COLUMN first_result TEXT;
ALTER TABLE sources ADD COLUMN last_ok_at TEXT;
ALTER TABLE sources ADD COLUMN last_complete_at TEXT;
ALTER TABLE sources ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sources ADD COLUMN missing TEXT;
ALTER TABLE hub_jobs ADD COLUMN first_attempt_at TEXT;
ALTER TABLE hub_jobs ADD COLUMN first_result TEXT;
ALTER TABLE hub_jobs ADD COLUMN last_ok_at TEXT;
ALTER TABLE hub_jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
UPDATE hub_jobs SET last_ok_at=last_run_at WHERE last_ok=1;
CREATE TABLE credentials (
  source TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  expires_at TEXT
);
-- Dřívější čas přijetí neprokazuje, že měření bylo úplné.
CREATE TRIGGER project_repository_change AFTER UPDATE OF repo ON projects
WHEN OLD.repo IS NOT NEW.repo
BEGIN
  UPDATE findings SET archived_at=NEW.updated_at,event='archived',updated_at=NEW.updated_at,revision=revision+1,
    actor='hub',note='Změna připojeného repozitáře' WHERE project_id=NEW.id AND source='hub-security' AND archived_at IS NULL;
  DELETE FROM security_scans WHERE project_id=NEW.id;
  DELETE FROM checks_current WHERE project_id=NEW.id AND source='hub-security';
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-security';
END;
