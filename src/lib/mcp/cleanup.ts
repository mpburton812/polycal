import { eq, inArray } from "drizzle-orm";

import type { getDb } from "@/lib/db/client";
import { mcpGrants, mcpTokens } from "@/lib/db/schema";

/** Deletes every MCP connection and token owned by a user or tied to a network. */
export async function purgeMcpConnections(
  db: ReturnType<typeof getDb>,
  owner: { userId: string } | { networkId: string },
): Promise<void> {
  const filter =
    "userId" in owner ? eq(mcpGrants.userId, owner.userId) : eq(mcpGrants.networkId, owner.networkId);
  await db
    .delete(mcpTokens)
    .where(inArray(mcpTokens.grantId, db.select({ id: mcpGrants.id }).from(mcpGrants).where(filter)));
  await db.delete(mcpGrants).where(filter);
}
