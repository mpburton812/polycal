import { isMcpEnabled } from "@/lib/mcp/config";
import { OAuthError } from "@/lib/mcp/oauth";

const MAX_BODY_BYTES = 256 * 1024;

/** JSON response that must not be cached. */
export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers },
  });
}

/** Returns a 404 when MCP is disabled, otherwise null. */
export function mcpDisabledResponse(): Response | null {
  return isMcpEnabled() ? null : jsonResponse({ error: "not_found" }, 404);
}

/** Reads a request body as text, rejecting oversized payloads. */
export async function readBody(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw new OAuthError("invalid_request", "Request too large.", 413);
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw new OAuthError("invalid_request", "Request too large.", 413);
  }
  return text;
}

/** Parses a form-encoded OAuth request body. */
export async function readForm(request: Request): Promise<URLSearchParams> {
  const text = await readBody(request);
  if (request.headers.get("content-type")?.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed ?? {})) {
        if (typeof value === "string") form.set(key, value);
      }
      return form;
    } catch {
      throw new OAuthError("invalid_request", "Malformed request body.");
    }
  }
  return new URLSearchParams(text);
}

/** Converts a thrown error into an OAuth error response. */
export function oauthErrorResponse(error: unknown): Response {
  if (error instanceof OAuthError) {
    return jsonResponse({ error: error.code, error_description: error.message }, error.status);
  }
  console.error("[mcp] oauth request failed", error);
  return jsonResponse({ error: "server_error" }, 500);
}
