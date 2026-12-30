-- Přihlášení přes passkey v kopii z tlačítka. Hub ukládá jen veřejné klíče, soukromý zůstává v zařízení.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL CHECK (alg IN (-7, -257)),
  -- Passkey platí jen pro doménu, na které vznikla.
  host TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
-- Tajný klíč k podpisu výzev. Výzvy se neukládají, aby nepřihlášený požadavek nic nezapisoval.
CREATE TABLE passkey_secret (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL
);
-- Použité výzvy do konce jejich platnosti, aby stejné přihlášení nešlo přehrát.
CREATE TABLE passkey_used (
  challenge TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  token_sha256 TEXT PRIMARY KEY,
  passkey_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
