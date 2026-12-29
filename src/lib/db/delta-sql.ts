/**
 * Versioned DDL applied after the schema freeze (PC-537).
 * Add a key when bumping SCHEMA_VERSION past 56. Do not edit an existing key.
 */
export const SCHEMA_DELTA_SQL: Record<number, string> = {
  57: `
ALTER TABLE stored_images ADD COLUMN storage_key TEXT
`,
  58: `
CREATE TABLE IF NOT EXISTS mcp_clients (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  secret_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_auth_requests (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_grants (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  network_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_user ON mcp_grants (user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_network ON mcp_grants (network_id);
CREATE TABLE IF NOT EXISTS mcp_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  code_challenge TEXT,
  redirect_uri TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_grant ON mcp_tokens (grant_id);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_expires ON mcp_tokens (expires_at)
`,
};
