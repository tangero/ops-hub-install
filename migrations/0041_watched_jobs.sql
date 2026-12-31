-- Pravidelné úlohy, které po doběhnutí zavolají tajnou adresu. Uložený je jen otisk tajemství.
-- NULL = adresa přestala platit po návratu databáze v čase, správce ji musí vyměnit.
CREATE TABLE watched_jobs (
  id           TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'hub-job-*' AND length(id)=20),
  project_id   TEXT NOT NULL,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  interval_min INTEGER NOT NULL CHECK (interval_min BETWEEN 15 AND 527040),
  token_sha256 TEXT UNIQUE,
  created_at   TEXT NOT NULL,
  UNIQUE (project_id, name)
);

-- Úloha je zdroj jako každý jiný (id = sources.source), ticho a poplach proto obstará stávající kontrola.
CREATE TRIGGER watched_job_added AFTER INSERT ON watched_jobs
BEGIN
  INSERT INTO sources(project_id,source,interval_min,registered_at)
    SELECT NEW.project_id,NEW.id,NEW.interval_min,NEW.created_at
    WHERE EXISTS (SELECT 1 FROM projects WHERE id=NEW.project_id AND active=1);
  INSERT INTO admin_events(at,action,project_id) VALUES(NEW.created_at,'job_issue',NEW.project_id);
END;
CREATE TRIGGER watched_job_rotated AFTER UPDATE OF token_sha256 ON watched_jobs WHEN OLD.token_sha256 IS NOT NEW.token_sha256
BEGIN
  INSERT INTO admin_events(at,action,project_id) VALUES(strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    CASE WHEN NEW.token_sha256 IS NULL THEN 'job_revoke' ELSE 'job_rotate' END,NEW.project_id);
END;
CREATE TRIGGER watched_job_removed AFTER DELETE ON watched_jobs
BEGIN
  -- Čas zrušení převezme archivace nálezu (check_removed).
  UPDATE checks_current SET written_at=max(written_at,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    WHERE project_id=OLD.project_id AND check_id=OLD.id||':silent';
  DELETE FROM checks_current WHERE project_id=OLD.project_id AND check_id=OLD.id||':silent';
  DELETE FROM sources WHERE project_id=OLD.project_id AND source=OLD.id;
  INSERT INTO admin_events(at,action,project_id)
    VALUES(strftime('%Y-%m-%dT%H:%M:%fZ','now'),'job_revoke',OLD.project_id);
END;

-- Pauza webu ukončí i hlídání jeho úloh. Po návratu běží lhůta znovu od začátku, adresa zůstává.
CREATE TRIGGER watched_jobs_paused AFTER UPDATE OF active ON projects WHEN OLD.active=1 AND NEW.active=0
BEGIN
  DELETE FROM checks_current WHERE project_id=NEW.id
    AND check_id IN (SELECT id||':silent' FROM watched_jobs WHERE project_id=NEW.id);
  DELETE FROM sources WHERE project_id=NEW.id AND source IN (SELECT id FROM watched_jobs WHERE project_id=NEW.id);
END;
CREATE TRIGGER watched_jobs_resumed AFTER UPDATE OF active ON projects WHEN OLD.active=0 AND NEW.active=1
BEGIN
  INSERT INTO sources(project_id,source,interval_min,registered_at)
    SELECT j.project_id,j.id,j.interval_min,NEW.updated_at FROM watched_jobs j WHERE j.project_id=NEW.id
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.project_id=j.project_id AND s.source=j.id);
END;
CREATE TRIGGER retire_watched_jobs AFTER INSERT ON retired_projects
BEGIN
  DELETE FROM watched_jobs WHERE project_id=NEW.project_id;
END;

-- Záloha může obsahovat úlohu mezitím zrušenou nebo adresu mezitím vyměněnou. Zrušená zmizí,
-- vyměněná se dál hlídá, její stará adresa ale platit nesmí. Poslední ohlášení v záloze je zastaralé,
-- lhůta proto běží znovu od obnovy, stejně jako po pauze.
CREATE TRIGGER reconcile_jobs AFTER INSERT ON recovery_request
BEGIN
  DELETE FROM watched_jobs WHERE id NOT IN (SELECT value FROM json_each(NEW.body,'$.jobs') WHERE type='text');
  UPDATE watched_jobs SET token_sha256=NULL WHERE token_sha256 IS NOT NULL
    AND id NOT IN (SELECT value FROM json_each(NEW.body,'$.jobKeys') WHERE type='text');
  DELETE FROM checks_current WHERE check_id IN (SELECT id||':silent' FROM watched_jobs);
  DELETE FROM sources WHERE source IN (SELECT id FROM watched_jobs);
  INSERT INTO sources(project_id,source,interval_min,registered_at)
    SELECT j.project_id,j.id,j.interval_min,json_extract(NEW.body,'$.at')
    FROM watched_jobs j JOIN projects p ON p.id=j.project_id AND p.active=1;
END;
