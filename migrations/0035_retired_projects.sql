-- Trvalé rozhodnutí vlastníka. Zmizení ze seznamu samo o sobě tento záznam nevytvoří.
CREATE TABLE retired_projects (
  project_id TEXT PRIMARY KEY NOT NULL CHECK (length(project_id) BETWEEN 1 AND 80 AND project_id NOT LIKE 'account:%'),
  retired_at TEXT NOT NULL
);

-- Vyřazené ID zůstane vyhrazené historii, i když doběhne starší synchronizace.
CREATE TRIGGER retired_insert BEFORE INSERT ON projects
WHEN NEW.active=1 AND EXISTS (SELECT 1 FROM retired_projects WHERE project_id=NEW.id)
BEGIN
  SELECT RAISE(ABORT,'Trvale vyřazené ID webu. Zvol nové ID.');
END;
CREATE TRIGGER retired_update BEFORE UPDATE OF active ON projects
WHEN NEW.active=1 AND EXISTS (SELECT 1 FROM retired_projects WHERE project_id=NEW.id)
BEGIN
  SELECT RAISE(ABORT,'Trvale vyřazené ID webu. Zvol nové ID.');
END;

-- Během pauzy je otisk zachovaný. Jiné adrese ani jinému repozitáři ho nepředáme.
-- Přesun stále aktivního webu funguje dál podle pravidel migrace 0020.
CREATE TRIGGER paused_identity BEFORE UPDATE OF active ON projects
WHEN OLD.scope='web' AND OLD.active=0 AND NEW.active=1 AND (
  rtrim(OLD.url,'/') IS NOT rtrim(NEW.url,'/') OR OLD.repo IS NOT NEW.repo OR
  (OLD.url IS NULL AND OLD.name IS NOT NEW.name))
BEGIN
  SELECT RAISE(ABORT,'Pozastavené ID patří jinému webu. Zvol nové ID.');
END;

-- Odvolání a ukončení měření jsou částí stejného příkazu jako vyřazení.
CREATE TRIGGER retire_project AFTER INSERT ON retired_projects
BEGIN
  UPDATE projects SET active=0,updated_at=max(updated_at,NEW.retired_at)
    WHERE id=NEW.project_id AND scope='web';
  DELETE FROM push_tokens WHERE project_id=NEW.project_id;
  DELETE FROM required_checks WHERE project_id=NEW.project_id;
  DELETE FROM checks_current WHERE project_id=NEW.project_id;
  DELETE FROM sources WHERE project_id=NEW.project_id;
  UPDATE findings SET archived_at=max(updated_at,NEW.retired_at),updated_at=max(updated_at,NEW.retired_at),
      event='archived',revision=revision+1,actor='hub',note=NULL
    WHERE project_id=NEW.project_id AND archived_at IS NULL AND closed_at IS NULL;
  INSERT INTO admin_events(at,action,project_id) VALUES(NEW.retired_at,'retire',NEW.project_id);
END;

-- Evidence změn bez tokenu, jeho otisku nebo obsahu hlášení.
CREATE TRIGGER retired_push BEFORE INSERT ON push_tokens
WHEN EXISTS(SELECT 1 FROM retired_projects WHERE project_id=NEW.project_id)
BEGIN
  SELECT RAISE(ABORT,'Vyřazený web nemůže přijímat hlášení.');
END;
CREATE TRIGGER push_issue AFTER INSERT ON push_tokens
BEGIN
  INSERT INTO admin_events(at,action,project_id) VALUES(NEW.created_at,'push_issue',NEW.project_id);
END;
CREATE TRIGGER push_rotate AFTER UPDATE OF token_sha256 ON push_tokens WHEN OLD.token_sha256<>NEW.token_sha256
BEGIN
  INSERT INTO admin_events(at,action,project_id)
    VALUES(coalesce(NEW.rotated_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),'push_rotate',NEW.project_id);
END;
CREATE TRIGGER push_revoke AFTER DELETE ON push_tokens
BEGIN
  INSERT INTO admin_events(at,action,project_id)
    VALUES(strftime('%Y-%m-%dT%H:%M:%fZ','now'),'push_revoke',OLD.project_id);
END;
