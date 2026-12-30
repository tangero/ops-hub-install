-- Rychlé opakování neúspěšné úlohy má ověřit obnovu, nikoli hlásit další výpadek.
-- Čas posledního pokusu se přitom dál ukládá do last_seen_at.
ALTER TABLE sources ADD COLUMN failure_counted_at TEXT;
UPDATE sources SET failure_counted_at=last_seen_at
 WHERE failures>0 AND source LIKE 'hub-%';
