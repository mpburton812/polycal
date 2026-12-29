import { getClientIpFromHeaders } from "@/lib/http/client-ip";
import { jsonResponse, mcpDisabledResponse, oauthErrorResponse, readForm } from "@/lib/mcp/http";
import { OAuthError, authenticateClient, exchangeToken } from "@/lib/mcp/oauth";
import { checkRateLimitPersistent } from "@/lib/rate-limit";

/** Issues and refreshes MCP access tokens. */
export async function POST(request: Request): Promise<Response> {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;
  try {
    const ip = getClientIpFromHeaders(request.headers);
    if (!(await checkRateLimitPersistent(`mcp-token:${ip}`, 120, 60_000))) {
      throw new OAuthError("temporarily_unavailable", "Too many requests.", 429);
    }
    const form = await readForm(request);
    const client = await authenticateClient(request.headers.get("authorization"), form);
    return jsonResponse(await exchangeToken(client, form));
  } catch (error) {
    return oauthErrorResponse(error);
  }
}
