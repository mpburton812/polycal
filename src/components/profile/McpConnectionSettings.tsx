"use client";

import { Alert, Box, Button, Paper, Stack, TextField, Typography } from "@mui/material";
import { useEffect, useState, useTransition } from "react";

import { listMcpConnectionsAction, revokeMcpConnectionAction } from "@/actions/mcp";
import type { McpConnectionView } from "@/lib/mcp/oauth";
import { brutalPaperSx, brutalSectionTitleSx } from "@/theme/brutalUi";

/** Shows the MCP server URL and lets the user disconnect AI assistants. */
export function McpConnectionSettings() {
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [connections, setConnections] = useState<McpConnectionView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let active = true;
    void listMcpConnectionsAction().then((result) => {
      if (!active || !result.enabled) return;
      setServerUrl(result.serverUrl);
      setConnections(result.connections);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!serverUrl) return null;

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(serverUrl ?? "");
      setCopied(true);
    } catch {
      setError("Copy failed. Select the URL and copy it manually.");
    }
  }

  function disconnect(id: string) {
    setError(null);
    startTransition(async () => {
      const result = await revokeMcpConnectionAction(id);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setConnections((current) => current.filter((connection) => connection.id !== id));
    });
  }

  return (
    <Paper elevation={0} sx={brutalPaperSx} component="section" aria-labelledby="mcp-settings-title">
      <Typography id="mcp-settings-title" variant="h6" component="h2" gutterBottom sx={brutalSectionTitleSx}>
        AI assistants
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Connect Gemini or another assistant that supports MCP. In Gemini, open Settings, then
        Connected Apps, add a custom app, and paste this URL.
      </Typography>
      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mb: 2 }}>
        <TextField
          label="MCP server URL"
          value={serverUrl}
          size="small"
          fullWidth
          slotProps={{ htmlInput: { readOnly: true } }}
        />
        <Button variant="outlined" onClick={() => void copyUrl()}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </Stack>
      {connections.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          No assistants are connected.
        </Typography>
      ) : (
        <Stack component="ul" spacing={1.5} sx={{ listStyle: "none", p: 0, m: 0 }}>
          {connections.map((connection) => (
            <Stack
              component="li"
              key={connection.id}
              direction={{ xs: "column", sm: "row" }}
              spacing={1}
              justifyContent="space-between"
              alignItems={{ sm: "center" }}
            >
              <Box>
                <Typography fontWeight={600}>{connection.clientName}</Typography>
                <Typography variant="body2" color="text.secondary">
                  {connection.networkName} · {connection.canWrite ? "Read and write" : "Read only"} ·
                  Connected {new Date(connection.createdAt).toLocaleDateString()}
                  {connection.lastUsedAt
                    ? ` · Last used ${new Date(connection.lastUsedAt).toLocaleDateString()}`
                    : ""}
                </Typography>
              </Box>
              <Button
                variant="outlined"
                color="error"
                disabled={pending}
                onClick={() => disconnect(connection.id)}
                aria-label={`Disconnect ${connection.clientName}`}
              >
                Disconnect
              </Button>
            </Stack>
          ))}
        </Stack>
      )}
    </Paper>
  );
}
