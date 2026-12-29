import { authorizationServerMetadata } from "@/lib/mcp/config";
import { jsonResponse, mcpDisabledResponse } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** OAuth authorization server metadata for MCP clients. */
export function GET(): Response {
  return mcpDisabledResponse() ?? jsonResponse(authorizationServerMetadata());
}
