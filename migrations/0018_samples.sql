-- Čas měření nezávisí na tom, kdy hub výsledek stáhl. Starším záznamům
-- nepřisuzujeme neznámý čas vzniku. Původní poslední příjem zůstává zachovaný.
ALTER TABLE sources ADD COLUMN last_sample_at TEXT;
UPDATE sources SET last_sample_at=(
  SELECT generated_at FROM security_scans WHERE project_id=sources.project_id
) WHERE source='hub-security';
