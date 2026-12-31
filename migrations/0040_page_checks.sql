-- Očekávaný text na stránce a vlastní mez pomalé odezvy. NULL = text se nehlídá, platí výchozí mez.
ALTER TABLE projects ADD COLUMN expected_text TEXT;
ALTER TABLE projects ADD COLUMN slow_ms INTEGER;

-- Rozběhlé zpomalení mezi měřeními. Web s normální odezvou tu řádek nemá, zapisuje se jen změna.
CREATE TABLE web_slow (
  project_id TEXT PRIMARY KEY NOT NULL,
  since      TEXT NOT NULL,
  confirmed  INTEGER NOT NULL,
  fast       INTEGER NOT NULL
);

-- Výsledek pro jiný text nebo jinou adresu nic nedokládá. Otevřený poplach počká na nové měření.
-- Zrušení textu kontrolu vyřadí, zpráva o nápravě nevznikne.
CREATE TRIGGER web_text_changed AFTER UPDATE OF url,expected_text ON projects
WHEN NEW.scope='web' AND (OLD.url IS NOT NEW.url OR OLD.expected_text IS NOT NEW.expected_text)
BEGIN
  DELETE FROM checks_current WHERE project_id=NEW.id AND check_id='hub.web.text' AND (NEW.url IS NULL OR NEW.expected_text IS NULL);
  UPDATE checks_current SET state='unknown',changed_at=NEW.updated_at,written_at=NEW.updated_at,link=NEW.url,
    message=CASE WHEN OLD.url IS NOT NEW.url THEN 'Změna adresy, čekáme na měření' ELSE 'Změna očekávaného textu, čekáme na měření' END
  WHERE project_id=NEW.id AND check_id='hub.web.text';
END;

-- Otevřený poplach nese text z prvního selhání. Po opravě očekávaného textu by zpráva dál hlásila ten starý.
CREATE TRIGGER web_text_alert AFTER UPDATE ON checks_current
WHEN NEW.check_id='hub.web.text' AND NEW.state='fail' AND OLD.message IS NOT NEW.message
BEGIN
  UPDATE alerts SET message=NEW.message WHERE project_id=NEW.project_id AND check_id=NEW.check_id AND closed_at IS NULL;
END;

-- Rychlost jiné adresy ani webu po pauze na dřívější měření nenavazuje.
CREATE TRIGGER web_slow_reset AFTER UPDATE OF url,active ON projects
WHEN NEW.scope='web' AND (OLD.url IS NOT NEW.url OR (OLD.active=1 AND NEW.active=0))
BEGIN
  DELETE FROM web_slow WHERE project_id=NEW.id;
  DELETE FROM checks_current WHERE project_id=NEW.id AND check_id='hub.web.speed';
END;
