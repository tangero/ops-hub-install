INSERT INTO projects(id,name,repo,level,tier,url,ga4_property,updated_at) VALUES
('a','obchod.example.org','obchod',2,'weby','https://obchod.example.org/',NULL,'2026-12-29T11:00:00.000Z'),
('b','magazin.example.org','magazin',1,'weby','https://magazin.example.org/','123456','2026-12-29T11:00:00.000Z'),
('c','klub.example.org','klub',1,'weby','https://klub.example.org/',NULL,'2026-12-29T11:00:00.000Z');
-- Smyšlené weby mají společnou doménu, v ukázce ale zůstávají samostatné.
INSERT INTO site_group_members(project_id,group_id) SELECT id,NULL FROM projects;
INSERT INTO checks_current(project_id,check_id,area,source,state,message,value,unit,observed_at,changed_at,written_at)
SELECT id,'web.uptime','web','hub-web',CASE WHEN id='a' THEN 'fail' ELSE 'ok' END,CASE WHEN id='a' THEN 'HTTP 503' ELSE 'HTTP 200' END,178,'ms','2026-12-29T13:15:00.000Z','2026-12-29T13:15:00.000Z','2026-12-29T13:15:00.000Z' FROM projects;
INSERT INTO checks_current(project_id,check_id,area,source,state,message,value,unit,observed_at,changed_at,written_at)
VALUES ('b','traffic.visits','návštěvnost','hub-ga4','warn','Návštěvnost klesla o 50 %.',350,'návštěv','2026-12-29T10:00:00.000Z','2026-12-29T10:00:00.000Z','2026-12-29T10:00:00.000Z');
INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,first_seen,opened_at,last_seen,updated_at,phase)
SELECT id,'test','test','hub-security','security.alerts','demo-lib · GHSA-2345-6789-9876','advisory','review',
'{"package":"demo-lib","ghsa":"GHSA-2345-6789-9876","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","url":"https://github.com/advisories/GHSA-2345-6789-9876","files":["private/package-lock.json"],"summary":"Zdroj <b>netýká se</b> soukromy@example.org token=neodeslat","installed":["1.1.0"],"fixed":["1.1.2"]}',
'2026-12-28T07:00:00.000Z','2026-12-28T07:00:00.000Z','2026-12-29T07:00:00.000Z','2026-12-29T07:00:00.000Z','review' FROM projects WHERE id IN ('a','b');
INSERT INTO sources(project_id,source,interval_min,last_seen_at,last_ok_at,last_complete_at,first_attempt_at,first_result)
SELECT id,'hub-web',15,'2026-12-29T22:30:00.000Z','2026-12-29T22:30:00.000Z','2026-12-29T22:30:00.000Z','2026-12-29T13:15:00.000Z','ok' FROM projects;
INSERT INTO hub_jobs(job,last_run_at,last_ok,last_ok_at,first_result,first_attempt_at) VALUES('web','2026-12-29T22:30:00.000Z',1,'2026-12-29T22:30:00.000Z','ok','2026-12-29T13:15:00.000Z');
INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,first_seen,opened_at,last_seen,updated_at,phase)
VALUES ('c','reader','reader','hub-security','security.alerts','reader-lib · GHSA-7654-3456-7899','advisory','review',
'{"package":"reader-lib","ghsa":"GHSA-7654-3456-7899","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","url":"https://github.com/advisories/GHSA-7654-3456-7899","files":["package-lock.json"],"summary":"Dodavatel zatím neuvedl opravenou verzi.","installed":["2.7.0"],"fixed":[]}',
'2026-12-29T08:00:00.000Z','2026-12-29T08:00:00.000Z','2026-12-29T08:00:00.000Z','2026-12-29T08:00:00.000Z','review');

-- Dvě různá hlášení pro tutéž knihovnu. Obchod má obě, klub pouze jedno.
INSERT INTO findings(project_id,fingerprint,group_key,source,check_id,title,kind,severity,evidence,first_seen,opened_at,last_seen,updated_at,phase)
SELECT id,ghsa,ghsa,'hub-security','security.alerts','table-lib · '||ghsa,'advisory',
CASE WHEN id='c' THEN 'warn' ELSE 'review' END,
json_object('package','table-lib','ghsa',ghsa,'id',reference,'revision','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  'files',json_array('package-lock.json','weby/poradna/package-lock.json','weby/poradna/package.json'),'installed',json_array('1.0.0'),'fixed',json_array('1.1.0')),
'2026-12-29T08:30:00.000Z','2026-12-29T08:30:00.000Z','2026-12-29T08:30:00.000Z','2026-12-29T08:30:00.000Z','review'
FROM projects CROSS JOIN (
SELECT 'GHSA-3456-4567-5678' ghsa,'CVE-2026-0001' reference
UNION ALL SELECT 'GHSA-3456-4567-9999','CVE-2026-0002')
WHERE id='a' OR (id='c' AND ghsa='GHSA-3456-4567-5678');
