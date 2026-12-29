import { Alert, Box, Paper, Typography } from "@mui/material";
import { notFound, redirect } from "next/navigation";

import { McpConsentForm } from "@/components/mcp/McpConsentForm";
import { auth } from "@/lib/auth";
import { hasWriteScope, isMcpEnabled } from "@/lib/mcp/config";
import { listConnectableNetworks, loadAuthRequest } from "@/lib/mcp/oauth";
import { brutalPageTitleSx, brutalPaperSx } from "@/theme/brutalUi";
import { GARDEN_TOKENS } from "@/theme/tokens";

export const dynamic = "force-dynamic";

/** Consent screen where a signed-in user approves an MCP connection. */
export default async function McpConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ request?: string }>;
}) {
  if (!isMcpEnabled()) notFound();
  const { request: requestId } = await searchParams;
  const session = await auth();
  if (!session?.user?.id) {
    redirect(`/login?callbackUrl=${encodeURIComponent(`/oauth/consent?request=${requestId ?? ""}`)}`);
  }

  const request = typeof requestId === "string" ? await loadAuthRequest(requestId) : null;
  const networks = request ? await listConnectableNetworks(session.user.id) : [];
  const preferred =
    networks.find((network) => network.networkId === session.user.activeNetworkId) ?? networks[0];

  return (
    <Box
      component="main"
      sx={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        bgcolor: GARDEN_TOKENS.background,
        p: 2,
      }}
    >
      <Paper elevation={0} sx={{ ...brutalPaperSx, width: "100%", maxWidth: 520 }}>
        <Typography variant="h5" component="h1" gutterBottom sx={brutalPageTitleSx}>
          Connect an AI assistant
        </Typography>
        {!request ? (
          <Alert severity="warning">
            This connection request has expired. Start the connection again from your assistant.
          </Alert>
        ) : session.user.isImpersonating ? (
          <Alert severity="warning">Apps cannot be connected while impersonating.</Alert>
        ) : session.user.mustChangePassword || !session.user.onboardingComplete ? (
          <Alert severity="warning">Finish setting up your PolyCal account first.</Alert>
        ) : !preferred ? (
          <Alert severity="warning">You need to belong to an active network to connect an assistant.</Alert>
        ) : (
          <McpConsentForm
            requestId={request.id}
            clientName={request.clientName}
            redirectHost={new URL(request.redirectUri).host}
            userName={session.user.displayName}
            networks={networks}
            defaultNetworkId={preferred.networkId}
            writeRequested={hasWriteScope(request.scope)}
          />
        )}
      </Paper>
    </Box>
  );
}
