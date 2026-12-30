CREATE TABLE deliveries (
  alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  last_sent TEXT NOT NULL,
  recovery_sent TEXT,
  remind_due INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(alert_id,channel)
);
INSERT INTO deliveries(alert_id,channel,last_sent,recovery_sent)
 SELECT id,'email',last_notified_at,CASE WHEN closed_at<=last_notified_at THEN last_notified_at END
 FROM alerts WHERE last_notified_at IS NOT NULL;
CREATE TABLE dispatch (
  channel TEXT PRIMARY KEY,
  lease TEXT,
  lease_until TEXT,
  last_attempt TEXT,
  last_success TEXT,
  last_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER delivery_due AFTER UPDATE OF revision ON findings
WHEN NEW.revision<>OLD.revision AND NEW.event IN ('worse','reassess','due','still_present') AND OLD.revisit_at IS NOT NULL
BEGIN
  UPDATE deliveries SET remind_due=1 WHERE alert_id IN (SELECT id FROM alerts WHERE project_id=NEW.project_id
    AND closed_at IS NULL AND check_id=CASE WHEN NEW.kind='check' THEN NEW.check_id ELSE 'finding:'||NEW.id END);
END;
