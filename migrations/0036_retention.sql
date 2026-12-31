-- Starý import neměl samostatnou volbu pro texty. Zůstanou číselné řady.
DELETE FROM top_items;
UPDATE checks_current SET details=NULL WHERE source='hub-gsc' AND details IS NOT NULL;

-- Nevyhodnocujeme staré parametry. Konektory při dalším měření doplní
-- vlastní povolené odkazy. Do adres pro kontrolu se nedoplňuje náhradní cesta.
UPDATE checks_current SET link=substr(link,1,min(instr(link||'?','?'),instr(link||'#','#'))-1)
  WHERE instr(link,'?') OR instr(link,'#');
UPDATE checks_current SET details=(
  SELECT json_group_array(json(CASE WHEN instr(value->>'link','?') OR instr(value->>'link','#')
    THEN json_remove(value,'$.link') ELSE value END)) FROM json_each(checks_current.details)
) WHERE json_valid(details) AND EXISTS (
  SELECT 1 FROM json_each(checks_current.details) WHERE instr(value->>'link','?') OR instr(value->>'link','#'));
UPDATE projects SET admin_url=NULL WHERE instr(admin_url,'?') OR instr(admin_url,'#');
UPDATE projects SET health_url=NULL WHERE instr(health_url,'?') OR instr(health_url,'#');
UPDATE projects SET ai_scope=NULL WHERE instr(ai_scope,'?') OR instr(ai_scope,'#');
UPDATE projects SET url=NULL WHERE instr(url,'?') OR instr(url,'#');
UPDATE projects SET gsc_property=NULL WHERE instr(gsc_property,'?') OR instr(gsc_property,'#');

-- Změna rozsahu výše mohla starou adresu přesunout do archivu.
UPDATE metric_archive SET origin='[skryto]' WHERE instr(origin,'?') OR instr(origin,'#');
-- Starý rozepsaný souhrn mohl obsahovat odkaz z doby před čištěním.
UPDATE digest_state SET pending=NULL WHERE pending IS NOT NULL;

CREATE INDEX metric_daily_day ON metric_daily(day);
CREATE INDEX deployments_time ON deployments(deployed_at);
CREATE INDEX findings_retention ON findings(coalesce(closed_at,archived_at),updated_at);

-- Výmaz osobních podkladů nemění pořadí revizí ani nevytvoří hlášení.
-- Klíč rozliší i případné další použití číselného id po návratu v čase.
CREATE TABLE forgotten_findings (
  finding_id INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  through_revision INTEGER NOT NULL CHECK(through_revision>0),
  erased_at TEXT NOT NULL,
  PRIMARY KEY (finding_id,project_id,first_seen)
);
CREATE TRIGGER forget_finding AFTER INSERT ON forgotten_findings
BEGIN
  UPDATE finding_events SET actor='[smazáno]',note=NULL,data='{}'
    WHERE finding_id=NEW.finding_id AND revision<=NEW.through_revision
    AND EXISTS (SELECT 1 FROM findings WHERE id=NEW.finding_id AND project_id=NEW.project_id AND first_seen=NEW.first_seen);
  UPDATE findings SET actor='[smazáno]',note=NULL,rationale=NULL,citation=NULL,citation_sha=NULL,
    revisit_reason=NULL,revisit_at=NULL,pr=NULL,tests=NULL,proposal=NULL,evidence='{}',context=''
    WHERE id=NEW.finding_id AND project_id=NEW.project_id AND first_seen=NEW.first_seen AND revision<=NEW.through_revision;
END;
