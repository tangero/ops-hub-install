-- Kurzor se posouvá až po doručení. Při pozdním hlášení rozhoduje pořadí
-- vložení. Rozpracovaný e-mail v DB zůstane jen do úspěchu, nového dne souhrnu nebo denního úklidu.
CREATE TABLE digest_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_at TEXT,
  last_event_id INTEGER,
  pending TEXT,
  lease TEXT,
  lease_until TEXT
);
INSERT INTO digest_state(id,last_at)
SELECT 1,(SELECT last_ok_at FROM hub_jobs WHERE job='digest');
