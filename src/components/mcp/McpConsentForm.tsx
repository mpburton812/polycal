"use client";

import {
  Alert,
  Button,
  FormControl,
  FormControlLabel,
  FormLabel,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { useState, useTransition } from "react";

import { decideMcpConsentAction } from "@/actions/mcp";

interface McpConsentFormProps {
  requestId: string;
  clientName: string;
  redirectHost: string;
  userName: string;
  networks: { networkId: string; name: string }[];
  defaultNetworkId: string;
  writeRequested: boolean;
}

/** Lets the user pick a network and access level for an MCP connection. */
export function McpConsentForm(props: McpConsentFormProps) {
  const [networkId, setNetworkId] = useState(props.defaultNetworkId);
  const [allowWrite, setAllowWrite] = useState(props.writeRequested);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [pending, startTransition] = useTransition();
  const busy = pending || leaving;

  function decide(approve: boolean) {
    setError(null);
    startTransition(async () => {
      const result = await decideMcpConsentAction({
        requestId: props.requestId,
        approve,
        networkId,
        allowWrite,
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setLeaving(true);
      window.location.assign(result.redirectUrl);
    });
  }

  return (
    <Stack spacing={2}>
      <Typography>
        <strong>{props.clientName}</strong> wants to access PolyCal as <strong>{props.userName}</strong>.
        After you choose, you will return to <strong>{props.redirectHost}</strong>.
      </Typography>
      <Alert severity="info">
        The assistant will receive the PolyCal information it reads, including details about other
        members of this network.
      </Alert>
      {error && <Alert severity="error">{error}</Alert>}
      <TextField
        select
        label="Network"
        value={networkId}
        onChange={(event) => setNetworkId(event.target.value)}
        disabled={busy}
      >
        {props.networks.map((network) => (
          <MenuItem key={network.networkId} value={network.networkId}>
            {network.name}
          </MenuItem>
        ))}
      </TextField>
      <FormControl disabled={busy}>
        <FormLabel id="mcp-access-label">Access</FormLabel>
        <RadioGroup
          aria-labelledby="mcp-access-label"
          value={allowWrite ? "write" : "read"}
          onChange={(event) => setAllowWrite(event.target.value === "write")}
        >
          <FormControlLabel
            value="read"
            control={<Radio />}
            label="Read only: view your schedule, notifications, people, places, feed, and partnerships."
          />
          {props.writeRequested && (
            <FormControlLabel
              value="write"
              control={<Radio />}
              label="Read and write: also create and change events, post to the feed, and update places, partnerships, and preferences."
            />
          )}
        </RadioGroup>
      </FormControl>
      <Stack direction="row" spacing={1} justifyContent="flex-end">
        <Button onClick={() => decide(false)} disabled={busy} color="inherit">
          Deny
        </Button>
        <Button variant="contained" onClick={() => decide(true)} disabled={busy}>
          {busy ? "Connecting…" : "Allow"}
        </Button>
      </Stack>
      <Typography variant="caption" color="text.secondary">
        You can disconnect this assistant at any time from Profile &amp; Settings.
      </Typography>
    </Stack>
  );
}
