ALTER TABLE findings ADD COLUMN proposal TEXT;
-- Automatický posudek je důkaz pro člověka. Nemění prioritu, odložení ani skutečnost, že je nález otevřený.
CREATE TRIGGER proposal_recorded AFTER INSERT ON finding_events
WHEN NEW.event='proposed'
BEGIN
  UPDATE finding_events SET data=json_set(data,'$.navrh',json((SELECT proposal FROM findings WHERE id=NEW.finding_id)))
  WHERE id=NEW.id;
END;
