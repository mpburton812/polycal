import { getClientIpFromHeaders } from "@/lib/http/client-ip";
import { mcpIssuer } from "@/lib/mcp/config";
import { jsonResponse, mcpDisabledResponse, oauthErrorResponse } from "@/lib/mcp/http";
import { OAuthError, startAuthorization } from "@/lib/mcp/oauth";
import { checkRateLimitPersistent } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** Starts the OAuth authorization flow and forwards the user to consent. */
export async function GET(request: Request): Promise<Response> {
  const disabled = mcpDisabledResponse();
  if (disabled) return disabled;
  try {
    const ip = getClientIpFromHeaders(request.headers);
    if (!(await checkRateLimitPersistent(`mcp-authorize:${ip}`, 30, 60_000))) {
      throw new OAuthError("temporarily_unavailable", "Too many requests.", 429);
    }
    const result = await startAuthorization(new URL(request.url).searchParams);
    if (result.kind === "error") {
      return jsonResponse({ error: "invalid_request", error_description: result.message }, 400);
    }
    const location =
      result.kind === "redirect"
        ? result.location
        : `${mcpIssuer()}/oauth/consent?request=${encodeURIComponent(result.requestId)}`;
    return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}
