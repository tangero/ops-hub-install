-- Popis verzí z veřejného vydání, čte se jednou denně.
CREATE TABLE release_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL CHECK (json_valid(body)),
  checked_at TEXT NOT NULL
);
-- Na každou verzi upozorní každý kanál jen jednou.
CREATE TABLE release_sent (
  channel TEXT NOT NULL,
  version TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (channel, version)
);
