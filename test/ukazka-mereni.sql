-- Pouze pro místní ukázku. Všechna data jsou smyšlená.
-- Magazin má 350 návštěv proti 700 v předchozím týdnu. Pokles je z vyhledávačů.
WITH RECURSIVE d(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM d WHERE i<30),
serie AS (
  SELECT date('2026-12-29T22:30:00.000Z','-'||i||' days') day,
         i%7-3 v, CASE WHEN i<=7 THEN 20 ELSE 70 END + 2*(i%7-3) AS organic
  FROM d
)
INSERT INTO metric_daily(project_id,metric,day,value)
SELECT 'b',m.key,day,m.value FROM serie,json_each(json_object(
  'traffic.visits',organic+30,
  'traffic.from.search',organic,
  'traffic.from.referral',12-v,
  'traffic.from.social',5,
  'traffic.from.ai',3+v,
  'traffic.from.other',10,
  'ai.reads.user',10+v,
  'ai.reads.search',30+2*v,
  'ai.reads.training',40-v,
  'ai.blocked',4
)) m;
INSERT INTO checks_current(project_id,check_id,area,source,state,message,details,observed_at,changed_at,written_at)
SELECT 'b','ai.roboti','AI roboti','hub-ai','ok','Za 7 dní dostali AI roboti 560 odpovědí 2xx.',
  '[{"title":"Na dotaz člověka","lines":["ChatGPT-User 70, shoda adres 70/70 (100 %)"]},{"title":"AI vyhledávání","lines":["OAI-SearchBot 210, shoda adres 205/210 (98 %)"]},{"title":"Trénování modelů","lines":["GPTBot 280, odmítnuto 28, shoda adres 270/280 (96 %)"]}]',
  last_seen_at,last_seen_at,last_seen_at FROM sources WHERE project_id='b' AND source='hub-web';

INSERT INTO security_scans(project_id,repo,generated_at,complete,revision)
SELECT p.id,p.repo,s.last_seen_at,1,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
FROM projects p JOIN sources s ON s.project_id=p.id AND s.source='hub-web';

INSERT INTO checks_current(project_id,check_id,area,source,state,message,value,observed_at,changed_at,written_at)
SELECT project_id,'security.alerts','bezpečnost','hub-security',CASE WHEN project_id='c' THEN 'warn' ELSE 'ok' END,
       CASE WHEN project_id='c' THEN 'Tento týden prověř opravu table-lib.' ELSE 'Chybí posouzení použití knihoven.' END,
       CASE WHEN project_id='c' THEN 1 ELSE 0 END,generated_at,generated_at,generated_at FROM security_scans;

WITH other(job,interval_min) AS (VALUES ('ai',360),('ga4',360),('security',1440))
INSERT INTO sources(project_id,source,interval_min,last_seen_at,last_sample_at,last_ok_at,last_complete_at,first_attempt_at,first_result)
SELECT project_id,'hub-'||job,o.interval_min,last_seen_at,last_seen_at,last_seen_at,last_seen_at,first_attempt_at,'ok'
FROM sources s CROSS JOIN other o WHERE s.source='hub-web' AND (project_id='b' OR job='security');

WITH other(name) AS (VALUES ('ai'),('ga4'),('registry'),('security'),('credentials'))
INSERT INTO hub_jobs(job,last_run_at,last_ok,last_ok_at,first_result,first_attempt_at)
SELECT name,last_run_at,last_ok,last_ok_at,first_result,first_attempt_at
FROM hub_jobs CROSS JOIN other WHERE job='web';
