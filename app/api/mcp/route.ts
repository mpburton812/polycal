import { getClientIpFromHeaders } from "@/lib/http/client-ip";
import { MCP_PATH, SUPPORTED_SCOPES, mcpIssuer } from "@/lib/mcp/config";
import { jsonResponse, mcpDisabledResponse, readBody } from "@/lib/mcp/http";
import { authenticateAccessToken } from "@/lib/mcp/oauth";
import { handleMcpMessage, rpcError } from "@/lib/mcp/protocol";
import { checkRateLimit, checkRateLimitPersistent } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 401 that tells MCP clients where to find OAuth metadata. */
function unauthorized(): Response {
  const metadata = `${mcpIssuer()}/.well-known/oauth-protected-resource${MCP_PATH}`;
  return jsonResponse({ error: "invalid_token" }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${metadata}", scope="${SUPPORTED_SCOPES.join(" ")}"`,
  });
}

/** Stateless Streamable HTTP MCP endpoint. */
export async function POST(request: Request): Promise<Response> {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;

  const header = request.headers.get("authorization") ?? "";
  const token = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : "";
  if (!token) return unauthorized();

  const ip = getClientIpFromHeaders(request.headers);
  const principal = await authenticateAccessToken(token);
  if (!principal) {
    if (!checkRateLimit(`mcp-bad-token:${ip}`, 60, 60_000)) {
      return jsonResponse({ error: "rate_limited" }, 429);
    }
    return unauthorized();
  }
  if (!(await checkRateLimitPersistent(`mcp:${principal.grantId}`, 120, 60_000))) {
    return jsonResponse(rpcError(null, -32000, "Too many requests."), 429, { "Retry-After": "60" });
  }

  let message: unknown;
  try {
    message = JSON.parse(await readBody(request));
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error."), 400);
  }

  if (Array.isArray(message)) {
    if (message.length === 0 || message.length > 10) {
      return jsonResponse(rpcError(null, -32600, "Invalid batch."), 400);
    }
    const replies = [];
    for (const entry of message) {
      const reply = await handleMcpMessage(entry, principal);
      if (reply) replies.push(reply);
    }
    return replies.length ? jsonResponse(replies) : new Response(null, { status: 202 });
  }

  const reply = await handleMcpMessage(message, principal);
  return reply ? jsonResponse(reply) : new Response(null, { status: 202 });
}

/** Server-sent event streams and session deletion are not offered. */
export function GET(request: Request): Response {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;
  if (!request.headers.get("authorization")) return unauthorized();
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export const DELETE = GET;
