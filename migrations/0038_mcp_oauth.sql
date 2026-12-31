-- Přístupy agentů k MCP. V D1 jsou jen otisky, samotný kód ani token hub neukládá.
CREATE TABLE mcp_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL,
  projects TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE mcp_tokens (
  token_sha256 TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('code','access','refresh')),
  challenge TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX mcp_tokens_grant ON mcp_tokens(grant_id);
-- Klíč pro podpis registrací a odvození nástupce obnovovacího tokenu. Registrace samotná se neukládá,
-- cizí požadavek proto do D1 nezapíše řádek.
CREATE TABLE mcp_secret (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL);
-- Záloha může obsahovat agenta, kterého správce mezitím odpojil. Po návratu D1 se připojí znovu všichni.
CREATE TRIGGER reconcile_agents AFTER INSERT ON recovery_request
BEGIN
  DELETE FROM mcp_tokens;
  DELETE FROM mcp_grants;
END;
