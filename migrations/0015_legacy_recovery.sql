-- Stará verze zavírala upozornění už při přechodu z fail na unknown nebo warn.
-- Vrátíme pouze poslední takový případ, pokud stále chybí potvrzení ok.
CREATE INDEX alert_sequence ON alerts(project_id,check_id,id);
CREATE INDEX events_by_check ON check_events(project_id,check_id,at);
CREATE TABLE legacy_gaps (
  alert_id INTEGER PRIMARY KEY,
  gap_at TEXT NOT NULL
);
INSERT INTO legacy_gaps(alert_id,gap_at)
SELECT a.id,a.closed_at FROM alerts a
JOIN checks_current c ON c.project_id=a.project_id AND c.check_id=a.check_id
WHERE a.closed_at IS NOT NULL AND c.state IN ('unknown','warn')
 AND EXISTS(SELECT 1 FROM check_events e WHERE e.project_id=a.project_id AND e.check_id=a.check_id
     AND e.at=a.closed_at AND e.from_state='fail' AND e.to_state IN ('unknown','warn'))
 AND NOT EXISTS(SELECT 1 FROM check_events e WHERE e.project_id=a.project_id AND e.check_id=a.check_id
     AND e.at>=a.closed_at AND e.to_state='ok')
 AND NOT EXISTS(SELECT 1 FROM alerts b WHERE b.project_id=a.project_id AND b.check_id=a.check_id
     AND (b.id>a.id OR b.closed_at IS NULL))
 AND NOT EXISTS(SELECT 1 FROM security_scans s WHERE c.check_id='security.alerts' AND s.project_id=a.project_id);

UPDATE alerts SET closed_at=NULL WHERE id IN (SELECT alert_id FROM legacy_gaps);
UPDATE deliveries SET remind_due=CASE WHEN recovery_sent IS NOT NULL THEN 1 ELSE 0 END,
  recovery_sent=NULL WHERE alert_id IN (SELECT alert_id FROM legacy_gaps);

INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,
  first_seen,opened_at,last_seen,updated_at,gap_since,event,note)
SELECT a.project_id,'check:'||a.check_id,'check:'||a.check_id,c.source,a.check_id,a.check_id,'check',
  CASE WHEN c.state='warn' THEN 'warn' ELSE 'fail' END,json_object('message',a.message),
  a.opened_at,a.opened_at,a.opened_at,c.written_at,CASE WHEN c.state='unknown' THEN g.gap_at END,
  'gap','Dřívější hlášení nemá potvrzené zotavení'
 FROM legacy_gaps g JOIN alerts a ON a.id=g.alert_id JOIN checks_current c ON c.project_id=a.project_id AND c.check_id=a.check_id
 WHERE 1
 ON CONFLICT(project_id,fingerprint) DO UPDATE SET
  first_seen=min(first_seen,excluded.first_seen),opened_at=excluded.opened_at,gap_since=excluded.gap_since,
  event='gap',note=excluded.note,revision=revision+1,updated_at=excluded.updated_at
 WHERE closed_at IS NULL AND archived_at IS NULL;

DROP TABLE legacy_gaps;
