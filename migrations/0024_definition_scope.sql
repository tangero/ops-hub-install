-- Vyřazený repozitář se přestane číst i při dokončení starší dávky.
CREATE TABLE definition_scope (
  id INTEGER PRIMARY KEY CHECK(id=1),
  selection TEXT CHECK(selection IS NULL OR json_valid(selection)),
  applied_at TEXT NOT NULL
);
INSERT INTO definition_scope VALUES(1,NULL,'');

CREATE TRIGGER definition_scope_change AFTER UPDATE OF selection ON definition_scope
WHEN OLD.selection IS NOT NEW.selection
BEGIN
  DELETE FROM definitions WHERE owner IS NOT json_extract(NEW.selection,'$.owner')
    OR (json_type(NEW.selection,'$.repos')='array'
        AND lower(repo) NOT IN (SELECT value FROM json_each(NEW.selection,'$.repos')));
  UPDATE checks_current SET defined=0
    WHERE defined=1 AND source NOT LIKE 'hub-%' AND source<>'hub'
    AND NOT EXISTS (SELECT 1 FROM definitions d WHERE d.project_id=checks_current.project_id);
  DELETE FROM sources WHERE source='hub-definitions'
    AND NOT EXISTS (SELECT 1 FROM definitions d WHERE d.project_id=sources.project_id);
  DELETE FROM checks_current WHERE check_id='hub-definitions:silent'
    AND NOT EXISTS (SELECT 1 FROM definitions d WHERE d.project_id=checks_current.project_id);
  UPDATE hub_jobs SET last_ok=0 WHERE job='definitions';
END;
