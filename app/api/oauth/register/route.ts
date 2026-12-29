import { getClientIpFromHeaders } from "@/lib/http/client-ip";
import { jsonResponse, mcpDisabledResponse, oauthErrorResponse, readBody } from "@/lib/mcp/http";
import { OAuthError, registerClient } from "@/lib/mcp/oauth";
import { checkRateLimitPersistent } from "@/lib/rate-limit";

/** Dynamic Client Registration for MCP clients. */
export async function POST(request: Request): Promise<Response> {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;
  try {
    const ip = getClientIpFromHeaders(request.headers);
    if (!(await checkRateLimitPersistent(`mcp-register:${ip}`, 30, 60 * 60_000))) {
      throw new OAuthError("temporarily_unavailable", "Too many registrations.", 429);
    }
    const text = await readBody(request);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new OAuthError("invalid_client_metadata", "Malformed JSON.");
    }
    return jsonResponse(await registerClient(body), 201);
  } catch (error) {
    return oauthErrorResponse(error);
  }
}
