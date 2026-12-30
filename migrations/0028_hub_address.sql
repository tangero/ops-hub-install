-- Adresa hubu do odkazů v upozorněních. Zapíše ji první přihlášení správce v kopii z tlačítka,
-- ostatním instalacím ji doplňuje instalátor do HUB_URL.
CREATE TABLE hub_address (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  url TEXT NOT NULL CHECK (url LIKE 'https://%'),
  saved_at TEXT NOT NULL
);
