import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { Session } from "next-auth";
import { z } from "zod";

import { logUserActivity } from "@/lib/audit";
import { timingSafeEqualStrings } from "@/lib/crypto/timing-safe-equal";
import { hashLinkToken } from "@/lib/crypto/token-hash";
import { getDb } from "@/lib/db/client";
import { ensureDbReady } from "@/lib/db/ensure-ready";
import {
  mcpAuthRequests,
  mcpClients,
  mcpGrants,
  mcpTokens,
  networks,
  users,
} from "@/lib/db/schema";
import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  AUTH_REQUEST_TTL_MS,
  GRANT_MAX_LIFETIME_MS,
  MAX_REGISTERED_CLIENTS,
  REFRESH_TOKEN_TTL_MS,
  UNUSED_CLIENT_TTL_MS,
  SCOPE_READ,
  SCOPE_WRITE,
  hasWriteScope,
  isAllowedRedirectUri,
  mcpIssuer,
  mcpResourceUrl,
  normalizeScope,
} from "@/lib/mcp/config";
import { getMembership, legacyRoleForUser, listActiveMemberships } from "@/lib/networks/membership";
import { canAccessRestrictedNetwork } from "@/lib/networks/roles";
import { resolveTimezone } from "@/lib/schedule/timezone";
import { clearExpiredModeration } from "@/lib/users/moderation-db";
import { networkRoleToLegacyRole } from "@/types/network";

type ClientRow = typeof mcpClients.$inferSelect;
type GrantRow = typeof mcpGrants.$inferSelect;

/** OAuth error with the HTTP status and RFC 6749 error code to return. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** ISO timestamp `ms` from now. */
function expiresIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/** True when an ISO expiry has passed. */
function isExpired(iso: string): boolean {
  return Date.parse(iso) <= Date.now();
}

/** Random URL-safe secret with a recognizable prefix. */
function newSecret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

/** Computes the PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Timestamp when a grant reaches its maximum lifetime. */
function grantDeadline(grant: GrantRow): number {
  return Date.parse(grant.createdAt) + GRANT_MAX_LIFETIME_MS;
}

/** Refresh token expiry, capped at the grant's maximum lifetime. */
function refreshExpiry(grant: GrantRow): string {
  return new Date(Math.min(Date.now() + REFRESH_TOKEN_TTL_MS, grantDeadline(grant))).toISOString();
}

/** Removes expired requests, tokens, grants, and client registrations nobody uses. */
async function pruneExpired(): Promise<void> {
  const db = getDb();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await db.delete(mcpAuthRequests).where(lt(mcpAuthRequests.expiresAt, now));
  await db.delete(mcpTokens).where(lt(mcpTokens.expiresAt, now));
  // Grants past their maximum lifetime are dead even if a refresh kept extending tokens.
  await db
    .delete(mcpTokens)
    .where(
      inArray(
        mcpTokens.grantId,
        db
          .select({ id: mcpGrants.id })
          .from(mcpGrants)
          .where(lt(mcpGrants.createdAt, new Date(nowMs - GRANT_MAX_LIFETIME_MS).toISOString())),
      ),
    );
  await db
    .delete(mcpGrants)
    .where(lt(mcpGrants.createdAt, new Date(nowMs - GRANT_MAX_LIFETIME_MS).toISOString()));
  // Skip brand-new grants whose first token may still be in flight.
  const settled = new Date(Date.now() - AUTH_CODE_TTL_MS).toISOString();
  await db
    .delete(mcpGrants)
    .where(
      and(
        lt(mcpGrants.createdAt, settled),
        notInArray(mcpGrants.id, db.select({ id: mcpTokens.grantId }).from(mcpTokens)),
      ),
    );
  // Registrations that never became a connection, or whose connection ended, are removed.
  const unusedBefore = new Date(nowMs - UNUSED_CLIENT_TTL_MS).toISOString();
  await db
    .delete(mcpClients)
    .where(
      and(
        lt(mcpClients.createdAt, unusedBefore),
        notInArray(mcpClients.id, db.select({ id: mcpGrants.clientId }).from(mcpGrants)),
        notInArray(mcpClients.id, db.select({ id: mcpAuthRequests.clientId }).from(mcpAuthRequests)),
      ),
    );
}

const registrationSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z
    .enum(["none", "client_secret_post", "client_secret_basic"])
    .optional(),
});

/** Registers an MCP client (RFC 7591) after checking its redirect URIs. */
export async function registerClient(body: unknown) {
  const parsed = registrationSchema.safeParse(body);
  if (!parsed.success) {
    throw new OAuthError("invalid_client_metadata", "Invalid client registration.");
  }
  const { redirect_uris: redirectUris } = parsed.data;
  if (!redirectUris.every(isAllowedRedirectUri)) {
    throw new OAuthError("invalid_redirect_uri", "Redirect URI is not allowed.");
  }

  await ensureDbReady();
  await pruneExpired();
  const [{ count } = { count: 0 }] = await getDb()
    .select({ count: sql<number>`count(*)` })
    .from(mcpClients);
  if (Number(count) >= MAX_REGISTERED_CLIENTS) {
    throw new OAuthError("temporarily_unavailable", "Too many registered clients.", 429);
  }
  const authMethod = parsed.data.token_endpoint_auth_method ?? "client_secret_basic";
  const secret = authMethod === "none" ? null : newSecret("pcs");
  const name =
    parsed.data.client_name?.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 80) ||
    "MCP client";
  const id = `mcp-client-${randomUUID()}`;
  const now = new Date();

  await getDb().insert(mcpClients).values({
    id,
    name,
    redirectUrisJson: JSON.stringify(redirectUris),
    authMethod,
    secretHash: secret ? hashLinkToken(secret) : null,
    createdAt: now.toISOString(),
  });

  return {
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

/** Loads a registered client by id. */
async function loadClient(clientId: string | null | undefined): Promise<ClientRow | null> {
  if (!clientId) return null;
  await ensureDbReady();
  const [row] = await getDb().select().from(mcpClients).where(eq(mcpClients.id, clientId)).limit(1);
  return row ?? null;
}

/** Redirect URIs registered for a client. */
function clientRedirectUris(client: ClientRow): string[] {
  return JSON.parse(client.redirectUrisJson) as string[];
}

/** Appends OAuth response parameters to a registered redirect URI. */
export function buildRedirect(redirectUri: string, params: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(key, value);
  }
  url.searchParams.set("iss", mcpIssuer());
  return url.toString();
}

export type AuthorizationStart =
  | { kind: "consent"; requestId: string }
  | { kind: "redirect"; location: string }
  | { kind: "error"; message: string };

/**
 * Validates an authorization request and stores it for the consent page.
 * Errors about the client or redirect URI are shown directly; later errors go
 * back to the verified redirect URI.
 */
export async function startAuthorization(params: URLSearchParams): Promise<AuthorizationStart> {
  const client = await loadClient(params.get("client_id"));
  if (!client) return { kind: "error", message: "Unknown client." };

  const registered = clientRedirectUris(client);
  const redirectUri = params.get("redirect_uri") ?? (registered.length === 1 ? registered[0]! : "");
  if (!registered.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
    return { kind: "error", message: "Invalid redirect URI." };
  }

  const state = params.get("state");
  const fail = (error: string, description: string): AuthorizationStart => ({
    kind: "redirect",
    location: buildRedirect(redirectUri, { error, error_description: description, state }),
  });

  if (state && state.length > 4096) return { kind: "error", message: "State is too long." };
  if (params.get("response_type") !== "code") {
    return fail("unsupported_response_type", "Only the code response type is supported.");
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail("invalid_request", "PKCE with S256 is required.");
  }
  const resource = params.get("resource");
  if (resource && resource.replace(/\/+$/, "") !== mcpResourceUrl() && resource.replace(/\/+$/, "") !== mcpIssuer()) {
    return fail("invalid_target", "Unknown resource.");
  }

  await pruneExpired();
  const requestId = randomUUID();
  await getDb().insert(mcpAuthRequests).values({
    id: requestId,
    clientId: client.id,
    redirectUri,
    state,
    codeChallenge,
    scope: normalizeScope(params.get("scope")),
    expiresAt: expiresIn(AUTH_REQUEST_TTL_MS),
  });
  return { kind: "consent", requestId };
}

/** Loads a pending authorization request with its client name. */
export async function loadAuthRequest(requestId: string) {
  await ensureDbReady();
  const [request] = await getDb()
    .select()
    .from(mcpAuthRequests)
    .where(eq(mcpAuthRequests.id, requestId))
    .limit(1);
  if (!request || isExpired(request.expiresAt)) return null;
  const client = await loadClient(request.clientId);
  if (!client) return null;
  return { ...request, clientName: client.name };
}

/** Networks a user may connect an MCP client to. */
export async function listConnectableNetworks(userId: string) {
  await ensureDbReady();
  const memberships = await listActiveMemberships(userId);
  return memberships
    .filter(
      (m) =>
        m.role !== "passive" &&
        canAccessRestrictedNetwork({ role: m.role, networkStatus: m.networkStatus }),
    )
    .map((m) => ({ networkId: m.networkId, name: m.networkName }));
}

/** Consumes a pending authorization request exactly once. */
async function consumeAuthRequest(requestId: string) {
  await ensureDbReady();
  const [request] = await getDb()
    .delete(mcpAuthRequests)
    .where(eq(mcpAuthRequests.id, requestId))
    .returning();
  if (!request || isExpired(request.expiresAt)) {
    throw new OAuthError("invalid_request", "This connection request has expired.");
  }
  return request;
}

/** Records the user's approval and returns the redirect carrying a one-time code. */
export async function approveAuthorization(input: {
  requestId: string;
  userId: string;
  networkId: string;
  allowWrite: boolean;
}): Promise<string> {
  await ensureDbReady();
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
  if (!user || user.status !== "active" || (await legacyRoleForUser(user.id)) === "passive") {
    throw new OAuthError("access_denied", "This account cannot connect apps.", 403);
  }
  const connectable = await listConnectableNetworks(user.id);
  if (!connectable.some((network) => network.networkId === input.networkId)) {
    throw new OAuthError("access_denied", "You cannot connect that network.", 403);
  }

  const request = await consumeAuthRequest(input.requestId);
  const scope =
    input.allowWrite && hasWriteScope(request.scope) ? `${SCOPE_READ} ${SCOPE_WRITE}` : SCOPE_READ;
  const grantId = `mcp-grant-${randomUUID()}`;
  await db.insert(mcpGrants).values({
    id: grantId,
    clientId: request.clientId,
    userId: user.id,
    networkId: input.networkId,
    scope,
    sessionVersion: user.sessionVersion,
    createdAt: new Date().toISOString(),
  });

  const code = newSecret("pcc");
  await db.insert(mcpTokens).values({
    tokenHash: hashLinkToken(code),
    grantId,
    kind: "code",
    expiresAt: expiresIn(AUTH_CODE_TTL_MS),
    codeChallenge: request.codeChallenge,
    redirectUri: request.redirectUri,
  });
  await logUserActivity(user.id, "mcp.connect", JSON.stringify({ grantId, networkId: input.networkId, scope }));
  return buildRedirect(request.redirectUri, { code, state: request.state });
}

/** Declines a pending authorization request. */
export async function denyAuthorization(requestId: string): Promise<string> {
  const request = await consumeAuthRequest(requestId);
  return buildRedirect(request.redirectUri, {
    error: "access_denied",
    error_description: "The user declined the connection.",
    state: request.state,
  });
}

/**
 * Authenticates the client on the token and revocation endpoints using HTTP
 * Basic, form credentials, or a bare client_id for public clients.
 */
export async function authenticateClient(
  authorization: string | null,
  form: URLSearchParams,
): Promise<ClientRow> {
  let clientId = form.get("client_id");
  let secret = form.get("client_secret");
  if (authorization?.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) throw new OAuthError("invalid_client", "Invalid client credentials.", 401);
    try {
      clientId = decodeURIComponent(decoded.slice(0, separator).replace(/\+/g, " "));
      secret = decodeURIComponent(decoded.slice(separator + 1).replace(/\+/g, " "));
    } catch {
      throw new OAuthError("invalid_client", "Invalid client credentials.", 401);
    }
  }

  const client = await loadClient(clientId);
  if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);
  if (client.secretHash) {
    if (!secret || !timingSafeEqualStrings(hashLinkToken(secret), client.secretHash)) {
      throw new OAuthError("invalid_client", "Invalid client credentials.", 401);
    }
  }
  return client;
}

/** Loads a token row of the given kind. */
async function loadToken(raw: string, kind: "code" | "access" | "refresh") {
  await ensureDbReady();
  const [row] = await getDb()
    .select()
    .from(mcpTokens)
    .where(and(eq(mcpTokens.tokenHash, hashLinkToken(raw)), eq(mcpTokens.kind, kind)))
    .limit(1);
  return row && !isExpired(row.expiresAt) ? row : null;
}

/** Loads a grant by id. */
async function loadGrant(grantId: string): Promise<GrantRow | null> {
  const [row] = await getDb().select().from(mcpGrants).where(eq(mcpGrants.id, grantId)).limit(1);
  return row ?? null;
}

/** Issues a new access token for a grant. */
async function issueAccessToken(grantId: string): Promise<string> {
  const token = newSecret("pca");
  await getDb().insert(mcpTokens).values({
    tokenHash: hashLinkToken(token),
    grantId,
    kind: "access",
    expiresAt: expiresIn(ACCESS_TOKEN_TTL_MS),
  });
  return token;
}

/** Builds the token endpoint response body. */
function tokenResponse(grant: GrantRow, accessToken: string, refreshToken: string) {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope: grant.scope,
  };
}

/**
 * Exchanges an authorization code or refresh token for an access token.
 * Refresh tokens are reused and extended, as Gemini's persistent linking expects.
 */
export async function exchangeToken(client: ClientRow, form: URLSearchParams) {
  const db = getDb();
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const [row] = await db
      .delete(mcpTokens)
      .where(and(eq(mcpTokens.tokenHash, hashLinkToken(code)), eq(mcpTokens.kind, "code")))
      .returning();
    if (!row || isExpired(row.expiresAt)) throw new OAuthError("invalid_grant", "Invalid code.");
    const grant = await loadGrant(row.grantId);
    const verifier = form.get("code_verifier") ?? "";
    const redirectUri = form.get("redirect_uri");
    const valid =
      grant?.clientId === client.id &&
      (redirectUri === null || redirectUri === row.redirectUri) &&
      /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
      timingSafeEqualStrings(pkceChallenge(verifier), row.codeChallenge);
    if (!grant || !valid) {
      if (grant) await revokeGrant(grant.id);
      throw new OAuthError("invalid_grant", "Invalid code or verifier.");
    }
    if (!(await resolveGrantSession(grant))) {
      await revokeGrant(grant.id);
      throw new OAuthError("invalid_grant", "This connection is no longer valid.");
    }
    const refreshToken = newSecret("pcr");
    await db.insert(mcpTokens).values({
      tokenHash: hashLinkToken(refreshToken),
      grantId: grant.id,
      kind: "refresh",
      expiresAt: refreshExpiry(grant),
    });
    return tokenResponse(grant, await issueAccessToken(grant.id), refreshToken);
  }

  if (grantType === "refresh_token") {
    const refreshToken = form.get("refresh_token") ?? "";
    const row = await loadToken(refreshToken, "refresh");
    const grant = row ? await loadGrant(row.grantId) : null;
    if (!row || !grant || grant.clientId !== client.id) {
      throw new OAuthError("invalid_grant", "Invalid refresh token.");
    }
    if (Date.now() >= grantDeadline(grant) || !(await resolveGrantSession(grant))) {
      await revokeGrant(grant.id);
      throw new OAuthError("invalid_grant", "This connection is no longer valid.");
    }
    await db.delete(mcpTokens).where(lt(mcpTokens.expiresAt, new Date().toISOString()));
    await db
      .update(mcpTokens)
      .set({ expiresAt: refreshExpiry(grant) })
      .where(eq(mcpTokens.tokenHash, row.tokenHash));
    return tokenResponse(grant, await issueAccessToken(grant.id), refreshToken);
  }

  throw new OAuthError("unsupported_grant_type", "Unsupported grant type.");
}

/** Deletes a grant and every token issued for it. */
export async function revokeGrant(grantId: string): Promise<void> {
  const db = getDb();
  await db.delete(mcpTokens).where(eq(mcpTokens.grantId, grantId));
  await db.delete(mcpGrants).where(eq(mcpGrants.id, grantId));
}

/** Revokes the connection behind a token presented to the revocation endpoint. */
export async function revokeToken(client: ClientRow, token: string): Promise<void> {
  const row = (await loadToken(token, "refresh")) ?? (await loadToken(token, "access"));
  const grant = row ? await loadGrant(row.grantId) : null;
  if (!grant || grant.clientId !== client.id) return;
  await revokeGrant(grant.id);
  await logUserActivity(grant.userId, "mcp.disconnect", grant.id);
}

export interface McpPrincipal {
  grantId: string;
  userId: string;
  networkId: string;
  networkName: string;
  displayName: string;
  timezone: string;
  canWrite: boolean;
  session: Session;
}

/**
 * Builds the session an MCP grant acts as, re-reading the account and
 * membership on every request. Platform-admin powers are never delegated.
 */
async function resolveGrantSession(grant: GrantRow): Promise<McpPrincipal | null> {
  const status = await clearExpiredModeration(grant.userId);
  const [user] = await getDb().select().from(users).where(eq(users.id, grant.userId)).limit(1);
  if (!user || (status ?? user.status) !== "active") return null;
  if (user.sessionVersion !== grant.sessionVersion) return null;
  if (Date.now() >= grantDeadline(grant)) return null;
  if ((await legacyRoleForUser(user.id)) === "passive") return null;

  const membership = await getMembership(user.id, grant.networkId);
  if (
    !membership ||
    membership.role === "passive" ||
    !canAccessRestrictedNetwork({ role: membership.role, networkStatus: membership.networkStatus })
  ) {
    return null;
  }

  const session: Session = {
    expires: expiresIn(ACCESS_TOKEN_TTL_MS),
    user: {
      id: user.id,
      name: user.displayName,
      email: user.username,
      displayName: user.displayName,
      role: networkRoleToLegacyRole(membership.role),
      accountStatus: "active",
      mustChangePassword: false,
      onboardingComplete: user.onboardingComplete,
      avatarKey: user.avatarKey ?? undefined,
      theme: user.theme,
      sessionVersion: user.sessionVersion,
      isImpersonating: false,
      activeNetworkId: membership.networkId,
      activeNetworkRole: membership.role,
      isPlatformAdmin: false,
      networkIds: [membership.networkId],
      emailLoginSession: false,
    },
  };

  return {
    grantId: grant.id,
    userId: user.id,
    networkId: membership.networkId,
    networkName: membership.networkName,
    displayName: user.displayName,
    timezone: resolveTimezone(user.timezone),
    canWrite: hasWriteScope(grant.scope),
    session,
  };
}

/** Resolves a bearer access token to the principal it represents. */
export async function authenticateAccessToken(token: string): Promise<McpPrincipal | null> {
  if (!token || token.length > 256) return null;
  const row = await loadToken(token, "access");
  const grant = row ? await loadGrant(row.grantId) : null;
  if (!grant) return null;
  const principal = await resolveGrantSession(grant);
  if (!principal) return null;

  const lastUsed = grant.lastUsedAt ? Date.parse(grant.lastUsedAt) : 0;
  if (Date.now() - lastUsed > 5 * 60_000) {
    await getDb()
      .update(mcpGrants)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(eq(mcpGrants.id, grant.id));
  }
  return principal;
}

export interface McpConnectionView {
  id: string;
  clientName: string;
  networkName: string;
  canWrite: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Lists a user's active MCP connections for the Profile page. */
export async function listConnections(userId: string): Promise<McpConnectionView[]> {
  await ensureDbReady();
  const db = getDb();
  const rows = await db
    .select({ grant: mcpGrants, clientName: mcpClients.name, networkName: networks.name })
    .from(mcpGrants)
    .innerJoin(mcpClients, eq(mcpClients.id, mcpGrants.clientId))
    .innerJoin(networks, eq(networks.id, mcpGrants.networkId))
    .where(eq(mcpGrants.userId, userId));
  if (rows.length === 0) return [];

  const [user] = await db
    .select({ sessionVersion: users.sessionVersion })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const refreshRows = await db
    .select({ grantId: mcpTokens.grantId, expiresAt: mcpTokens.expiresAt })
    .from(mcpTokens)
    .where(
      and(
        inArray(mcpTokens.grantId, rows.map((row) => row.grant.id)),
        eq(mcpTokens.kind, "refresh"),
      ),
    );
  const live = new Set(refreshRows.filter((row) => !isExpired(row.expiresAt)).map((row) => row.grantId));

  return rows
    .filter(
      (row) =>
        live.has(row.grant.id) &&
        row.grant.sessionVersion === user?.sessionVersion &&
        Date.now() < grantDeadline(row.grant),
    )
    .map((row) => ({
      id: row.grant.id,
      clientName: row.clientName,
      networkName: row.networkName,
      canWrite: hasWriteScope(row.grant.scope),
      createdAt: row.grant.createdAt,
      lastUsedAt: row.grant.lastUsedAt,
    }));
}

/** Revokes one of the user's own connections. */
export async function revokeUserConnection(userId: string, grantId: string): Promise<boolean> {
  await ensureDbReady();
  const grant = await loadGrant(grantId);
  if (!grant || grant.userId !== userId) return false;
  await revokeGrant(grant.id);
  await logUserActivity(userId, "mcp.disconnect", grant.id);
  return true;
}
