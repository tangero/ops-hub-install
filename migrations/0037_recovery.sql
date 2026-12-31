-- Po návratu D1 v čase předá vlastník jediný příkaz. Běžící hub tabulku
-- nepoužívá. Výběr se nezachová v tabulce, veškeré změny platí společně.
CREATE TABLE recovery_request (
  id INTEGER PRIMARY KEY CHECK(id=1),
  body TEXT NOT NULL CHECK (json_valid(body) AND json_extract(body,'$.version') IS 1
    AND json_type(body,'$.at') IS 'text' AND json_type(body,'$.keys') IS 'array'
    AND json_type(body,'$.push') IS 'array' AND json_type(body,'$.codes') IS 'array'
    AND json_type(body,'$.active') IS 'array' AND json_type(body,'$.retired') IS 'array'
    AND json_type(body,'$.erased') IS 'array' AND json_type(body,'$.keep') IS 'array'
    AND json_type(body,'$.pause') IS 'array' AND json_type(body,'$.alreadyPaused') IS 'array')
);

CREATE TRIGGER reconcile_access AFTER INSERT ON recovery_request
BEGIN
  -- Všechny relace, podepsané výzvy a rozpracované kódy přestanou platit.
  DELETE FROM sessions;
  DELETE FROM passkey_secret;
  DELETE FROM passkey_used;
  DELETE FROM passkeys WHERE rowid NOT IN (SELECT value FROM json_each(NEW.body,'$.keys') WHERE type='integer');
  UPDATE passkey_codes SET expires_at=0 WHERE used_at IS NULL;
  INSERT INTO passkey_codes(fingerprint,purpose,host,expires_at)
    SELECT value->>0,value->>1,'',0 FROM json_each(NEW.body,'$.codes') WHERE true
    ON CONFLICT(fingerprint) DO NOTHING;

  INSERT INTO retired_projects(project_id,retired_at)
    SELECT value->>0,value->>1 FROM json_each(NEW.body,'$.retired') WHERE true
    ON CONFLICT(project_id) DO NOTHING;
  UPDATE projects SET active=0,updated_at=max(updated_at,NEW.body->>'at')
    WHERE scope='web' AND active=1 AND id NOT IN (SELECT value FROM json_each(NEW.body,'$.active') WHERE type='text');
  DELETE FROM push_tokens WHERE project_id NOT IN (SELECT value FROM json_each(NEW.body,'$.push') WHERE type='text')
    OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=push_tokens.project_id AND p.active=1 AND p.scope='web');

  -- Seznam z tlačítka se znovu načítá i při pouhém spuštění cronu.
  -- Přeneseme jen prověřené položky obnoveného seznamu. Jejich adresy
  -- ani celý seznam webů nejsou součástí souboru s evidencí výmazů.
  UPDATE site_list SET body=json_object(
    'weby',json((SELECT json_group_array(json(w.value)) FROM json_each(site_list.body,'$.weby') w
      WHERE w.key IN (SELECT value FROM json_each(NEW.body,'$.keep')))),
    'paused',json((SELECT json_group_array(json(v)) FROM (
      SELECT w.value AS v FROM json_each(site_list.body,'$.weby') w
        WHERE w.key IN (SELECT value FROM json_each(NEW.body,'$.pause'))
      UNION ALL
      SELECT p.value FROM json_each(site_list.body,'$.paused') p
        WHERE p.key IN (SELECT value FROM json_each(NEW.body,'$.alreadyPaused'))
    )))),revision=revision+1,updated_at=NEW.body->>'at'
    WHERE id=1;

  -- Zápis znovu spustí výmaz včetně historie. Starší evidence nesníží rozsah.
  INSERT OR REPLACE INTO forgotten_findings(finding_id,project_id,first_seen,through_revision,erased_at)
    SELECT value->>0,value->>1,value->>2,value->>3,value->>4 FROM json_each(NEW.body,'$.erased') j
    WHERE NOT EXISTS (SELECT 1 FROM forgotten_findings x
      WHERE x.finding_id=(j.value->>0) AND x.project_id=(j.value->>1) AND x.first_seen=(j.value->>2)
      AND x.through_revision>(j.value->>3));
  DELETE FROM top_items;
  UPDATE checks_current SET details=NULL WHERE source='hub-gsc' AND details IS NOT NULL;
  UPDATE digest_state SET pending=NULL,lease=NULL,lease_until=NULL;
  -- V záloze mohou být záznamy, které mezitím překročily dobu uchování.
  DELETE FROM metric_daily WHERE day<date(NEW.body->>'at','-399 days');
  DELETE FROM costs WHERE period<strftime('%Y-%m',NEW.body->>'at','start of month','-24 months');
  DELETE FROM admin_events WHERE at<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-365 days');
  DELETE FROM deployments WHERE deployed_at<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-365 days');
  DELETE FROM account_events WHERE observed_at<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-90 days');
  DELETE FROM usage_hourly WHERE hour<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-90 days');
  DELETE FROM metric_archive WHERE day<date(NEW.body->>'at','-90 days');
  DELETE FROM check_events WHERE at<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-90 days');
  DELETE FROM alerts WHERE closed_at<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-90 days');
  INSERT OR REPLACE INTO forgotten_findings
    SELECT id,project_id,first_seen,revision,NEW.body->>'at' FROM findings f
    WHERE max(coalesce(closed_at,archived_at),updated_at)<strftime('%Y-%m-%dT%H:%M:%fZ',NEW.body->>'at','-365 days')
      AND NOT EXISTS (SELECT 1 FROM forgotten_findings x
        WHERE x.finding_id=f.id AND x.project_id=f.project_id AND x.first_seen=f.first_seen AND x.through_revision>=f.revision);
  INSERT INTO admin_events(at,action) VALUES(NEW.body->>'at','d1_restore');
  DELETE FROM recovery_request WHERE id=NEW.id;
END;
