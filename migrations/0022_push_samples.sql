-- Zdroj posílá i dílčí zprávy. Čas posledního implicitního měření patří
-- jednotlivé kontrole. Využijeme řádek, který se při přijetí beztak mění.
ALTER TABLE sources ADD COLUMN implicit_samples TEXT;
UPDATE sources AS s SET implicit_samples=(
  SELECT json_group_object(c.check_id,max(c.observed_at,coalesce(s.last_sample_at,s.last_seen_at,c.observed_at)))
  FROM checks_current c WHERE c.project_id=s.project_id AND c.source=s.source
) WHERE s.source<>'hub' AND s.source NOT LIKE 'hub-%';

-- Jedna kontrola webu nesmí potvrdit úspěch jiné úlohy se stejným id.
-- Při kolizi vrátíme celou zprávu včetně metrik a času přijetí.
CREATE TRIGGER push_check_owner BEFORE INSERT ON checks_current
WHEN NEW.source<>'hub' AND NEW.source NOT LIKE 'hub-%'
 AND EXISTS(SELECT 1 FROM checks_current WHERE project_id=NEW.project_id AND check_id=NEW.check_id AND source<>NEW.source)
BEGIN
  SELECT RAISE(ABORT,'check_source_conflict');
END;
