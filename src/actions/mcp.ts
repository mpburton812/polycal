"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireSession } from "@/lib/actions/context";
import { auth } from "@/lib/auth";
import { getDelegatedSession } from "@/lib/auth/delegated-session";
import { isMcpEnabled, mcpResourceUrl } from "@/lib/mcp/config";
import {
  OAuthError,
  approveAuthorization,
  denyAuthorization,
  listConnections,
  revokeUserConnection,
  type McpConnectionView,
} from "@/lib/mcp/oauth";

const decisionSchema = z.object({
  requestId: z.string().min(1).max(64),
  approve: z.boolean(),
  networkId: z.string().max(128),
  allowWrite: z.boolean(),
});

/**
 * Approves or declines an MCP connection from the consent page. Returns the
 * client redirect for the browser to follow, because CSP form-action blocks
 * cross-origin form redirects.
 */
export async function decideMcpConsentAction(
  input: z.infer<typeof decisionSchema>,
): Promise<{ ok: true; redirectUrl: string } | { ok: false; message: string }> {
  if (!isMcpEnabled() || getDelegatedSession()) return { ok: false, message: "Unavailable." };
  const session = await requireSession();
  if (!session.ok) return session;
  if (session.user.isImpersonating) {
    return { ok: false, message: "Apps cannot be connected while impersonating." };
  }
  const full = await auth();
  if (full?.user?.mustChangePassword || full?.user?.onboardingComplete === false) {
    return { ok: false, message: "Finish setting up your PolyCal account first." };
  }
  const parsed = decisionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Invalid request." };

  try {
    const { requestId, approve, networkId, allowWrite } = parsed.data;
    const redirectUrl = approve
      ? await approveAuthorization({ requestId, userId: session.user.id, networkId, allowWrite })
      : await denyAuthorization(requestId);
    return { ok: true, redirectUrl };
  } catch (error) {
    if (error instanceof OAuthError) return { ok: false, message: error.message };
    throw error;
  }
}

/** Lists the signed-in user's MCP connections and the server URL. */
export async function listMcpConnectionsAction(): Promise<{
  enabled: boolean;
  serverUrl: string;
  connections: McpConnectionView[];
}> {
  if (!isMcpEnabled()) return { enabled: false, serverUrl: "", connections: [] };
  const session = await requireSession();
  if (!session.ok) return { enabled: false, serverUrl: "", connections: [] };
  return {
    enabled: true,
    serverUrl: mcpResourceUrl(),
    connections: await listConnections(session.user.id),
  };
}

/** Disconnects one of the signed-in user's MCP connections. */
export async function revokeMcpConnectionAction(grantId: string): Promise<{ ok: boolean; message: string }> {
  const session = await requireSession();
  if (!session.ok) return session;
  if (typeof grantId !== "string" || !(await revokeUserConnection(session.user.id, grantId))) {
    return { ok: false, message: "Connection not found." };
  }
  revalidatePath("/profile");
  return { ok: true, message: "Disconnected." };
}
