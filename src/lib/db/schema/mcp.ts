import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * OAuth clients registered by MCP hosts through Dynamic Client Registration.
 * Only a SHA-256 digest of any client secret is stored.
 */
export const mcpClients = sqliteTable("mcp_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUrisJson: text("redirect_uris_json").notNull(),
  authMethod: text("auth_method", {
    enum: ["none", "client_secret_post", "client_secret_basic"],
  }).notNull(),
  secretHash: text("secret_hash"),
  createdAt: text("created_at").notNull(),
});

/**
 * Pending authorization requests waiting for the user's consent. Storing them
 * server-side keeps the post-login callback short and free of embedded URLs.
 */
export const mcpAuthRequests = sqliteTable("mcp_auth_requests", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  state: text("state"),
  codeChallenge: text("code_challenge").notNull(),
  scope: text("scope").notNull(),
  expiresAt: text("expires_at").notNull(),
});

/**
 * One approved connection between a user, a single network, and an MCP client.
 * No foreign keys: account and network removal delete these rows explicitly.
 */
export const mcpGrants = sqliteTable(
  "mcp_grants",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    networkId: text("network_id").notNull(),
    scope: text("scope").notNull(),
    sessionVersion: integer("session_version").notNull(),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
  },
  (table) => [
    index("idx_mcp_grants_user").on(table.userId),
    index("idx_mcp_grants_network").on(table.networkId),
  ],
);

/** Hashed authorization codes, access tokens, and refresh tokens for a grant. */
export const mcpTokens = sqliteTable(
  "mcp_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id").notNull(),
    kind: text("kind", { enum: ["code", "access", "refresh"] }).notNull(),
    expiresAt: text("expires_at").notNull(),
    codeChallenge: text("code_challenge"),
    redirectUri: text("redirect_uri"),
  },
  (table) => [
    index("idx_mcp_tokens_grant").on(table.grantId),
    index("idx_mcp_tokens_expires").on(table.expiresAt),
  ],
);
