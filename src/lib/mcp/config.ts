import { getPublicAppUrl, isNonProductionEnvironment } from "@/lib/env";

export const MCP_PATH = "/api/mcp";
export const OAUTH_BASE_PATH = "/api/oauth";

export const SCOPE_READ = "polycal:read";
export const SCOPE_WRITE = "polycal:write";
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

export const AUTH_REQUEST_TTL_MS = 15 * 60_000;
export const AUTH_CODE_TTL_MS = 5 * 60_000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60_000;
/** Longest a connection stays valid after the user approved it, however often it refreshes. */
export const GRANT_MAX_LIFETIME_MS = 180 * 24 * 60 * 60_000;
/** Registered clients with no connection are deleted after this long. */
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60_000;
/** Upper bound on stored client registrations. */
export const MAX_REGISTERED_CLIENTS = 5_000;

/** Google's documented OAuth redirect hosts for Gemini connected apps. */
const GOOGLE_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);

/** MCP is on unless an operator sets `MCP_ENABLED=0`. */
export function isMcpEnabled(): boolean {
  const raw = process.env.MCP_ENABLED?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

/** OAuth issuer and base URL for every advertised MCP endpoint. */
export function mcpIssuer(): string {
  return getPublicAppUrl();
}

/** Canonical URL of the MCP endpoint. */
export function mcpResourceUrl(): string {
  return `${mcpIssuer()}${MCP_PATH}`;
}

/** True for loopback hosts used by local MCP clients. */
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Extra redirect URI prefixes an operator allows, comma separated in
 * `MCP_ALLOWED_REDIRECT_URIS`.
 */
function extraRedirectPrefixes(): string[] {
  return (process.env.MCP_ALLOWED_REDIRECT_URIS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Decides whether an OAuth client may redirect to `uri`. Dynamic registration
 * is open, so only Google's redirect hosts, operator-listed prefixes, and
 * loopback outside production are accepted.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;

  if (isLoopback(parsed.hostname)) {
    return (
      isNonProductionEnvironment() && (parsed.protocol === "http:" || parsed.protocol === "https:")
    );
  }
  if (parsed.protocol !== "https:") return false;

  if (GOOGLE_REDIRECT_HOSTS.has(parsed.hostname) && !parsed.port) {
    return /^\/(r|a)\/.+/.test(parsed.pathname);
  }

  return extraRedirectPrefixes().some((prefix) => {
    try {
      const allowed = new URL(prefix);
      if (allowed.origin !== parsed.origin) return false;
      const base = allowed.pathname.endsWith("/") ? allowed.pathname : `${allowed.pathname}/`;
      return parsed.pathname === allowed.pathname || parsed.pathname.startsWith(base);
    } catch {
      return false;
    }
  });
}

/**
 * Normalizes a requested scope string. Unknown scopes are ignored and an empty
 * request asks for both, because clients often omit scope. Read is always included.
 */
export function normalizeScope(raw: string | null | undefined): string {
  const requested = new Set((raw ?? "").split(/\s+/).filter(Boolean));
  const known = SUPPORTED_SCOPES.filter((scope) => requested.has(scope));
  if (known.length === 0) return SUPPORTED_SCOPES.join(" ");
  return known.includes(SCOPE_WRITE) ? SUPPORTED_SCOPES.join(" ") : SCOPE_READ;
}

/** True when a granted scope string includes write access. */
export function hasWriteScope(scope: string): boolean {
  return scope.split(" ").includes(SCOPE_WRITE);
}

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata() {
  const issuer = mcpIssuer();
  const base = `${issuer}${OAUTH_BASE_PATH}`;
  const authMethods = ["none", "client_secret_post", "client_secret_basic"];
  return {
    issuer,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: authMethods,
    revocation_endpoint_auth_methods_supported: authMethods,
    scopes_supported: [...SUPPORTED_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
}

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [mcpIssuer()],
    scopes_supported: [...SUPPORTED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "PolyCal",
  };
}
