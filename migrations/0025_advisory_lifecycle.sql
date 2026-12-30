-- Doklad člověka se vztahuje ke konkrétnímu řádku v konkrétní revizi.
-- Běžný commit jinde v repozitáři sám nemění okolnosti nálezu.
ALTER TABLE findings ADD COLUMN citation_sha TEXT;
UPDATE findings SET citation_sha=json_extract(evidence,'$.revision')
 WHERE kind='advisory' AND citation IS NOT NULL;
UPDATE findings SET context=json_remove(context,'$[6]')
 WHERE kind='advisory' AND json_valid(context) AND json_array_length(context)=7;

-- Pokles priority ukončí červené upozornění. Nález i přehled doručení
-- zůstanou v historii. Zprávu o opravě dovolí až událost verified.
UPDATE alerts SET closed_at=(
  SELECT f.updated_at FROM findings f
  WHERE f.project_id=alerts.project_id AND 'finding:'||f.id=alerts.check_id
) WHERE closed_at IS NULL AND EXISTS (
  SELECT 1 FROM findings f WHERE f.kind='advisory' AND f.severity<>'fail'
    AND f.project_id=alerts.project_id AND 'finding:'||f.id=alerts.check_id
);
CREATE TRIGGER advisory_priority_lowered AFTER UPDATE OF severity ON findings
WHEN NEW.kind='advisory' AND OLD.severity='fail' AND NEW.severity<>'fail'
BEGIN
  UPDATE alerts SET closed_at=NEW.updated_at
    WHERE project_id=NEW.project_id AND check_id='finding:'||NEW.id AND closed_at IS NULL;
END;
