-- Starý výběr zahrnoval 3xx, robots.txt a užší seznam jmen. Srovnání po týdnech
-- se obnoví až nad stejnou definicí. Původní čísla si ponechají běžnou retenci.
INSERT INTO metric_archive (project_id,metric,day,value,origin,archived_at)
SELECT m.project_id, m.metric, m.day, m.value, 'ai:v1:'||coalesce(p.ai_scope,''),
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM metric_daily m LEFT JOIN projects p ON p.id=m.project_id
WHERE m.metric IN ('ai.reads.user','ai.reads.search','ai.reads.training','ai.blocked');

DELETE FROM metric_daily WHERE metric IN ('ai.reads.user','ai.reads.search','ai.reads.training','ai.blocked');
DELETE FROM checks_current WHERE source='hub-ai' AND check_id='ai.roboti' AND state='ok';
UPDATE hub_jobs SET last_ok=0 WHERE job='ai';
