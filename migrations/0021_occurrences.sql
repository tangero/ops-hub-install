-- Čtení výchozího stavu a výpočet změn probíhají mimo transakci D1.
-- Dva souběžné přehledy nemohou oba navazovat na tentýž výchozí stav.
ALTER TABLE security_scans ADD COLUMN previous_at TEXT;
CREATE TRIGGER security_scan_order BEFORE INSERT ON security_scans
WHEN NEW.previous_at IS NOT (SELECT generated_at FROM security_scans WHERE project_id=NEW.project_id)
BEGIN
  SELECT RAISE(ABORT,'security_scan_changed');
END;

-- Výpis aktuálně otevřených čísel může být kratší i po ručním uzavření.
-- V rozpracované instalaci obnovíme čísla za současné otevření z historie.
-- Při návratu již ověřeného problému začíná nové kolo.
UPDATE findings AS f SET evidence=json_set(f.evidence,'$.tracked',json((
  SELECT json_group_array(number) FROM (
    SELECT n.value AS number FROM finding_events e,
      json_each(coalesce(e.data->'$.numbers',e.data->'$.zdroj.numbers','[]')) n
    WHERE e.finding_id=f.id AND n.type='integer' AND e.revision >= coalesce(
      (SELECT max(h.revision) FROM finding_events h WHERE h.finding_id=f.id AND h.event='returned'),1)
    UNION SELECT value FROM json_each(f.evidence,'$.numbers') WHERE type='integer'
    ORDER BY 1
  )
))) WHERE f.kind='advisory' AND f.closed_at IS NULL AND f.archived_at IS NULL;
