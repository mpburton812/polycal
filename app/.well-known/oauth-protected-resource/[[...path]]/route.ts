import { protectedResourceMetadata } from "@/lib/mcp/config";
import { jsonResponse, mcpDisabledResponse } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Protected resource metadata pointing MCP clients at PolyCal's OAuth server. */
export function GET(): Response {
  return mcpDisabledResponse() ?? jsonResponse(protectedResourceMetadata());
}
