-- Starý Worker po změně stavu opakoval stejný přechod ve druhé dávce.
-- Wrangler při shodě čísla seřadí soubory jménem. Ochrana platí před 0006_findings.
CREATE TRIGGER IF NOT EXISTS single_check_event BEFORE INSERT ON check_events
WHEN EXISTS (
  SELECT 1 FROM check_events e
  WHERE e.project_id=NEW.project_id AND e.check_id=NEW.check_id AND e.at=NEW.at
    AND e.to_state=NEW.to_state AND e.id=(
      SELECT max(p.id) FROM check_events p
      WHERE p.project_id=NEW.project_id AND p.check_id=NEW.check_id AND p.at=NEW.at))
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Dřívější postup zavíral upozornění už při přechodu z fail na unknown nebo warn.
-- Nálezy podle GHSA se uzavírají samostatně až po ověření všech výskytů a verze.
CREATE TRIGGER IF NOT EXISTS confirmed_check_recovery BEFORE UPDATE OF closed_at ON alerts
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND EXISTS(
  SELECT 1 FROM checks_current c
  WHERE c.project_id=NEW.project_id AND c.check_id=NEW.check_id AND c.state<>'ok')
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Druhá dávka staré verze mohla dorazit až po ověřeném zotavení.
CREATE TRIGGER IF NOT EXISTS ignore_delayed_open BEFORE INSERT ON alerts
WHEN EXISTS (
  SELECT 1 FROM checks_current c
  WHERE c.project_id=NEW.project_id AND c.check_id=NEW.check_id
    AND (c.state<>'fail' OR c.changed_at>NEW.opened_at))
BEGIN
  SELECT RAISE(IGNORE);
END;
