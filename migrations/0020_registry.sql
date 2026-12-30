-- Převzetí registru je jedna dávka od označení předchozích webů po úklid.
-- Starší odpověď z GitHubu nesmí přepsat mezitím převzaté nastavení.
CREATE TRIGGER registry_order BEFORE UPDATE OF active ON projects
WHEN OLD.scope='web' AND NEW.updated_at<OLD.updated_at
BEGIN
  SELECT RAISE(ABORT,'Zastaralý registr webů');
END;

-- Vyřazení kontroly není ověřená oprava. Zaznamenáme čas rozhodnutí o vyřazení,
-- nikoli starší čas posledního výsledku, který mohl předcházet i rozhodnutí správce.
DROP TRIGGER check_removed;
CREATE TRIGGER check_removed AFTER DELETE ON checks_current
BEGIN
  UPDATE findings SET
    archived_at=max(updated_at,OLD.written_at,coalesce((SELECT updated_at FROM projects WHERE id=OLD.project_id),'')),
    updated_at=max(updated_at,OLD.written_at,coalesce((SELECT updated_at FROM projects WHERE id=OLD.project_id),'')),
    event='archived',revision=revision+1,actor='hub',note=NULL
  WHERE project_id=OLD.project_id AND fingerprint='check:'||OLD.check_id AND closed_at IS NULL AND archived_at IS NULL;
END;

CREATE TRIGGER registry_source_removed AFTER DELETE ON sources WHEN OLD.declared=1
BEGIN
  DELETE FROM checks_current WHERE project_id=OLD.project_id AND
    (source=OLD.source OR (source='hub' AND check_id=OLD.source||':silent'));
END;

-- Při přejmenování sledujeme tentýž web. Změnu ze staré na novou adresu
-- nesmí dokládat staré HTTP 200. Nové měření potvrdí stav pod stejným ID.
CREATE TRIGGER registry_web_changed AFTER UPDATE OF url,health_url ON projects
WHEN NEW.scope='web' AND (OLD.url IS NOT NEW.url OR OLD.health_url IS NOT NEW.health_url)
BEGIN
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-web';
  DELETE FROM checks_current WHERE project_id=NEW.id AND (
    check_id='hub-web:silent' OR
    (check_id='web.uptime' AND NEW.url IS NULL) OR
    (check_id='web.health' AND NEW.health_url IS NULL));
  UPDATE checks_current SET state='unknown',message='Změna adresy, čekáme na měření',
    value=NULL,unit=NULL,details=NULL,changed_at=NEW.updated_at,written_at=NEW.updated_at,
    link=CASE WHEN check_id='web.uptime' THEN NEW.url ELSE NEW.health_url END
  WHERE project_id=NEW.id AND source='hub-web' AND (
    (check_id='web.uptime' AND OLD.url IS NOT NEW.url) OR
    (check_id='web.health' AND OLD.health_url IS NOT NEW.health_url));
END;

-- Rozhraní RDAP popisuje konkrétní doménu. Pro novou adresu vyžádáme
-- vlastní kontrolu bez čekání na další týdenní běh.
CREATE TRIGGER registry_domain_changed AFTER UPDATE OF url ON projects
WHEN NEW.scope='web' AND OLD.url IS NOT NEW.url
BEGIN
  DELETE FROM checks_current WHERE project_id=NEW.id AND (source='hub-domains' OR check_id='hub-domains:silent');
  DELETE FROM sources WHERE project_id=NEW.id AND source='hub-domains';
  UPDATE hub_jobs SET last_ok=0 WHERE job='domains';
END;
