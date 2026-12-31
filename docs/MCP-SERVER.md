# MCP server

PolyCal exposes a Model Context Protocol (MCP) server so AI assistants such as Gemini can act for a signed-in user.

## Connecting

- Server URL: `<AUTH_URL>/api/mcp`
- Transport: stateless Streamable HTTP (JSON responses, no SSE stream)
- Auth: OAuth 2.1 authorization code with PKCE (S256) and Dynamic Client Registration

Gemini users add the server URL as a custom app under **Settings → Connected Apps** on gemini.google.com.

## Endpoints

| Path | Purpose |
|------|---------|
| `/.well-known/oauth-protected-resource/api/mcp` | Protected resource metadata |
| `/.well-known/oauth-authorization-server` | Authorization server metadata |
| `/api/oauth/register` | Dynamic Client Registration |
| `/api/oauth/authorize` | Starts authorization and forwards to `/oauth/consent` |
| `/api/oauth/token` | Code exchange and refresh |
| `/api/oauth/revoke` | Revokes a connection |
| `/api/mcp` | MCP JSON-RPC endpoint |

## Security model

- Each connection is bound to one user and one network. Platform-admin powers are never delegated.
- Scopes are `polycal:read` and `polycal:write`. The user picks the access level on the consent page.
- Tokens are stored as SHA-256 digests. Access tokens last 1 hour. Refresh tokens last 90 days and are extended on use without rotation, which Gemini's persistent linking requires. A connection ends 180 days after it was approved, and the user must connect again.
- Client registrations that never become a connection are deleted after 24 hours, and at most 5,000 registrations are kept.
- Every request rechecks the account status, `sessionVersion`, and network membership.
- Notifications are filtered to the connected network, including feed reply, place, and Message of the Day notifications. The inbox is filtered before it is limited to 50.
- MCP reads do not mark proposals as viewed, and a calendar sync retry updates only the caller's calendar.
- Tools call the existing server actions through a delegated session (`src/lib/auth/delegated-session.ts`). IDs for proposals, places, people, and feed items are checked against the connected network first.
- Requests are rate limited, and write actions are recorded in the activity log as `mcp.tool`.
- Redirect URIs are limited to Google's OAuth redirect hosts. Loopback redirects are allowed outside production.

## Configuration

| Variable | Effect |
|----------|--------|
| `MCP_ENABLED=0` | Turns off the MCP server and its OAuth endpoints |
| `MCP_ALLOWED_REDIRECT_URIS` | Comma-separated extra HTTPS redirect URI prefixes for other MCP clients |

## Tools

| Tool | Action |
|------|--------|
| `get_connection` | Get connection info |
| `list_schedule` | View schedule |
| `check_conflicts` | Check scheduling conflicts |
| `list_notifications` | Read notification inbox |
| `list_people` | List people |
| `list_places` | List places |
| `list_feed` | Read the feed |
| `list_partnerships` | View partnerships |
| `list_networks` | List my networks |
| `get_message_of_the_day` | Read the Message of the Day |
| `get_calendar_sync_status` | Check calendar sync status |
| `get_event` | View event details |
| `list_my_drafts` | List my drafts |
| `create_draft` | Create a proposal draft |
| `update_draft` | Edit a proposal draft |
| `submit_proposal` | Submit a proposal |
| `nudge_pending_voters` | Nudge people who haven't voted |
| `create_sleeping_plan` | Create a quick sleeping plan |
| `reschedule_event` | Reschedule an event |
| `cancel_event` | Cancel an event |
| `rename_event` | Rename an event |
| `set_event_tentative` | Mark an event tentative |
| `update_attendees` | Update event attendees |
| `respond_to_attendee_change` | Respond to an attendee change |
| `withdraw_acceptance` | Withdraw my acceptance |
| `return_to_draft` | Turn an event back into a draft |
| `delete_draft` | Delete a draft |
| `share_event_to_feed` | Share an event to the feed |
| `dismiss_notification` | Dismiss a notification |
| `dismiss_all_notifications` | Dismiss all notifications |
| `post_to_feed` | Post to the feed |
| `comment_on_feed` | Comment on the feed |
| `toggle_feed_like` | Like or unlike on the feed |
| `create_place` | Create a place |
| `update_place` | Update a place |
| `propose_partnership` | Propose a partnership |
| `respond_to_partnership` | Respond to a partnership request |
| `get_preferences` | View my preferences |
| `update_profile` | Update my profile |
| `update_notification_preferences` | Update notification preferences |
| `retry_calendar_sync` | Retry a calendar sync |
| `send_support_message` | Send a support message |
