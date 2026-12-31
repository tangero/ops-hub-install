-- Kód se do databáze neposílá. Otisk po spotřebování zůstává pro zákaz opakování.
CREATE TABLE passkey_codes (
  fingerprint TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('setup','recovery')),
  host TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
-- Provozní záznamy neobsahují identitu zařízení, přihlašovací údaje ani vyplněný text.
CREATE TABLE admin_events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  project_id TEXT
);
CREATE INDEX admin_events_at ON admin_events(at);
