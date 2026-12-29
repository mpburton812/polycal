import { getClientIpFromHeaders } from "@/lib/http/client-ip";
import { mcpDisabledResponse, oauthErrorResponse, readForm } from "@/lib/mcp/http";
import { OAuthError, authenticateClient, revokeToken } from "@/lib/mcp/oauth";
import { checkRateLimitPersistent } from "@/lib/rate-limit";

/** Revokes the MCP connection behind a token (RFC 7009). */
export async function POST(request: Request): Promise<Response> {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;
  try {
    const ip = getClientIpFromHeaders(request.headers);
    if (!(await checkRateLimitPersistent(`mcp-revoke:${ip}`, 60, 60_000))) {
      throw new OAuthError("temporarily_unavailable", "Too many requests.", 429);
    }
    const form = await readForm(request);
    const client = await authenticateClient(request.headers.get("authorization"), form);
    await revokeToken(client, form.get("token") ?? "");
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}
