-- Čtení a posouzení mají oddělené stavy. Archivace zdroje není zotavení.
CREATE TABLE findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  group_key TEXT NOT NULL,
  source TEXT NOT NULL,
  check_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('check','advisory')),
  severity TEXT NOT NULL CHECK(severity IN ('fail','warn','review','watch')),
  evidence TEXT NOT NULL DEFAULT '{}',
  context TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  gap_since TEXT,
  archived_at TEXT,
  closed_at TEXT,
  phase TEXT NOT NULL DEFAULT 'new' CHECK(phase IN ('new','review','deferred','prepared','deployed','verified','returned')),
  impact TEXT NOT NULL DEFAULT 'unknown' CHECK(impact IN ('unknown','affected','unaffected')),
  rationale TEXT,
  citation TEXT,
  revisit_at TEXT,
  revisit_reason TEXT,
  pr TEXT,
  tests TEXT,
  deployed_sha TEXT,
  deployed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'hub',
  event TEXT NOT NULL DEFAULT 'new',
  note TEXT,
  UNIQUE(project_id,fingerprint)
);
CREATE INDEX findings_active ON findings(archived_at,closed_at,project_id);
CREATE INDEX findings_group ON findings(group_key);
CREATE INDEX findings_due ON findings(revisit_at) WHERE revisit_at IS NOT NULL;
CREATE TABLE finding_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES findings(id),
  revision INTEGER NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  phase TEXT NOT NULL,
  impact TEXT NOT NULL,
  severity TEXT NOT NULL,
  note TEXT,
  data TEXT NOT NULL,
  UNIQUE(finding_id,revision)
);
CREATE INDEX finding_events_at ON finding_events(at);
CREATE TABLE security_scans (
  project_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  complete INTEGER NOT NULL,
  revision TEXT
);
CREATE TABLE deployments (
  project_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  version TEXT NOT NULL,
  deployed_at TEXT NOT NULL,
  revision TEXT,
  PRIMARY KEY(project_id,provider,version)
);
CREATE INDEX deployments_recent ON deployments(project_id,deployed_at);

-- Provozní kontrola, její přechod a upozornění se zapíší v jedné transakci.
-- Po přechodu na položkový přehled řešíme bezpečnost přímo po nálezech.
CREATE TRIGGER finding_created AFTER INSERT ON findings
BEGIN
  INSERT INTO finding_events(finding_id,revision,at,actor,event,phase,impact,severity,note,data)
  VALUES(NEW.id,NEW.revision,NEW.updated_at,NEW.actor,NEW.event,NEW.phase,NEW.impact,NEW.severity,NEW.note,NEW.evidence);
END;
CREATE TRIGGER finding_changed AFTER UPDATE OF revision ON findings
WHEN NEW.revision <> OLD.revision
BEGIN
  INSERT INTO finding_events(finding_id,revision,at,actor,event,phase,impact,severity,note,data)
  VALUES(NEW.id,NEW.revision,NEW.updated_at,NEW.actor,NEW.event,NEW.phase,NEW.impact,NEW.severity,NEW.note,
    json_object('důvod',NEW.rationale,'doklad',NEW.citation,'do',NEW.revisit_at,'podmínka',NEW.revisit_reason,
      'pr',NEW.pr,'testy',NEW.tests,'nasazení',NEW.deployed_sha,'zdroj',json(NEW.evidence)));
END;
INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,
  first_seen,opened_at,last_seen,updated_at)
SELECT project_id,'check:'||check_id,'check:'||check_id,source,check_id,check_id,'check',state,
  json_object('message',message),changed_at,changed_at,observed_at,written_at
FROM checks_current WHERE state IN ('warn','fail');

CREATE TRIGGER check_insert AFTER INSERT ON checks_current
BEGIN
  INSERT INTO check_events(project_id,check_id,from_state,to_state,at,message)
  VALUES(NEW.project_id,NEW.check_id,NULL,NEW.state,NEW.changed_at,NEW.message);
END;
CREATE TRIGGER check_change AFTER UPDATE OF state ON checks_current
WHEN OLD.state <> NEW.state
BEGIN
  INSERT INTO check_events(project_id,check_id,from_state,to_state,at,message)
  VALUES(NEW.project_id,NEW.check_id,OLD.state,NEW.state,NEW.changed_at,NEW.message);
END;
CREATE TRIGGER check_transition AFTER INSERT ON check_events
WHEN NEW.check_id <> 'security.alerts' OR NOT EXISTS(SELECT 1 FROM security_scans WHERE project_id=NEW.project_id)
BEGIN
  INSERT INTO alerts(project_id,check_id,opened_at,message)
  SELECT NEW.project_id,NEW.check_id,NEW.at,NEW.message WHERE NEW.to_state='fail'
  ON CONFLICT(project_id,check_id) WHERE closed_at IS NULL DO NOTHING;

  UPDATE alerts SET closed_at=NEW.at,muted_until=NULL
  WHERE NEW.to_state='ok' AND project_id=NEW.project_id AND check_id=NEW.check_id AND closed_at IS NULL;

  INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,
    first_seen,opened_at,last_seen,updated_at)
  SELECT NEW.project_id,'check:'||NEW.check_id,'check:'||NEW.check_id,c.source,NEW.check_id,NEW.check_id,
    'check',NEW.to_state,json_object('message',NEW.message,'value',c.value,'unit',c.unit),
    NEW.at,NEW.at,c.observed_at,NEW.at
  FROM checks_current c WHERE c.project_id=NEW.project_id AND c.check_id=NEW.check_id AND NEW.to_state IN ('fail','warn')
  ON CONFLICT(project_id,fingerprint) DO UPDATE SET
    severity=excluded.severity,source=excluded.source,last_seen=excluded.last_seen,evidence=excluded.evidence,
    updated_at=NEW.at,revision=revision+1,actor='hub',note=NULL,gap_since=NULL,archived_at=NULL,
    opened_at=CASE WHEN closed_at IS NOT NULL THEN NEW.at ELSE opened_at END,
    event=CASE WHEN closed_at IS NOT NULL THEN 'returned' WHEN severity='warn' AND NEW.to_state='fail' THEN 'worse'
               WHEN gap_since IS NOT NULL THEN 'resumed' ELSE 'changed' END,
    phase=CASE WHEN closed_at IS NOT NULL THEN 'returned' WHEN severity='warn' AND NEW.to_state='fail' THEN 'review' ELSE phase END,
    revisit_at=CASE WHEN severity='warn' AND NEW.to_state='fail' THEN NULL ELSE revisit_at END,
    revisit_reason=CASE WHEN severity='warn' AND NEW.to_state='fail' THEN NULL ELSE revisit_reason END,
    pr=CASE WHEN closed_at IS NULL THEN pr END, tests=CASE WHEN closed_at IS NULL THEN tests END,
    deployed_sha=CASE WHEN closed_at IS NULL THEN deployed_sha END, deployed_at=CASE WHEN closed_at IS NULL THEN deployed_at END,
    closed_at=NULL;

  UPDATE findings SET gap_since=NEW.at,event='gap',updated_at=NEW.at,revision=revision+1,actor='hub',note=NULL
  WHERE NEW.to_state='unknown' AND project_id=NEW.project_id AND fingerprint='check:'||NEW.check_id
    AND gap_since IS NULL AND closed_at IS NULL;

  UPDATE findings SET phase='verified',closed_at=NEW.at,event='verified',updated_at=NEW.at,revision=revision+1,
    actor='hub',note=NEW.message,gap_since=NULL,revisit_at=NULL,revisit_reason=NULL,archived_at=NULL
  WHERE NEW.to_state='ok' AND project_id=NEW.project_id AND fingerprint='check:'||NEW.check_id AND closed_at IS NULL;
END;
CREATE TRIGGER check_refresh AFTER UPDATE ON checks_current
WHEN NEW.state=OLD.state AND NEW.state IN ('warn','fail')
BEGIN
  UPDATE findings SET last_seen=NEW.observed_at,evidence=json_object('message',NEW.message,'value',NEW.value,'unit',NEW.unit)
  WHERE project_id=NEW.project_id AND fingerprint='check:'||NEW.check_id AND closed_at IS NULL;
END;
CREATE TRIGGER check_removed AFTER DELETE ON checks_current
BEGIN
  UPDATE findings SET archived_at=OLD.written_at,event='archived',updated_at=OLD.written_at,revision=revision+1,actor='hub',note=NULL
  WHERE project_id=OLD.project_id AND fingerprint='check:'||OLD.check_id AND closed_at IS NULL AND archived_at IS NULL;
END;

CREATE TRIGGER advisory_alert AFTER INSERT ON findings
WHEN NEW.kind='advisory' AND NEW.severity='fail'
BEGIN
  INSERT INTO alerts(project_id,check_id,opened_at,message)
  VALUES(NEW.project_id,'finding:'||NEW.id,NEW.opened_at,NEW.title);
END;
CREATE TRIGGER finding_alert_update AFTER UPDATE OF revision ON findings
WHEN NEW.revision<>OLD.revision
BEGIN
  INSERT INTO alerts(project_id,check_id,opened_at,message)
  SELECT NEW.project_id,'finding:'||NEW.id,NEW.updated_at,NEW.title
  WHERE NEW.kind='advisory' AND NEW.severity='fail' AND NEW.closed_at IS NULL AND NEW.archived_at IS NULL
  ON CONFLICT(project_id,check_id) WHERE closed_at IS NULL DO NOTHING;
  UPDATE alerts SET closed_at=NEW.closed_at,muted_until=NEW.revisit_at,
    last_notified_at=CASE WHEN NEW.event IN ('worse','reassess','due','still_present') AND OLD.revisit_at IS NOT NULL
      THEN NULL ELSE last_notified_at END
  WHERE project_id=NEW.project_id AND closed_at IS NULL AND check_id=CASE WHEN NEW.kind='check' THEN NEW.check_id ELSE 'finding:'||NEW.id END;
  DELETE FROM alerts WHERE NEW.archived_at IS NOT NULL AND project_id=NEW.project_id AND closed_at IS NULL
    AND check_id=CASE WHEN NEW.kind='check' THEN NEW.check_id ELSE 'finding:'||NEW.id END;
END;
