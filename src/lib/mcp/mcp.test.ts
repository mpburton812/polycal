import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next-auth", () => ({
  default: () => ({ handlers: {}, auth: async () => null, signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock("@/theme/fonts", () => ({ fontFamilies: { body: "sans-serif", display: "sans-serif" } }));
vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("next-auth/providers/credentials", () => ({ default: (config: unknown) => config }));

import { getDb, resetDbSingleton } from "@/lib/db/client";
import { ensureDbReady } from "@/lib/db/ensure-ready";
import {
  calendarConnections,
  mcpClients,
  mcpGrants,
  networkChatMessages,
  networkMembers,
  networks,
  proposalInvitees,
  proposals,
  rateLimitBuckets,
  userActivityLog,
  users,
} from "@/lib/db/schema";
import { proposalInvitees as inviteeTable } from "@/lib/db/schema";
import { isAllowedRedirectUri, normalizeScope } from "@/lib/mcp/config";
import { toInstant } from "@/lib/mcp/guards";
import {
  approveAuthorization,
  authenticateAccessToken,
  authenticateClient,
  exchangeToken,
  listConnectableNetworks,
  listConnections,
  pkceChallenge,
  registerClient,
  revokeToken,
  startAuthorization,
  type McpPrincipal,
} from "@/lib/mcp/oauth";
import { GRANT_MAX_LIFETIME_MS, UNUSED_CLIENT_TTL_MS } from "@/lib/mcp/config";
import { MCP_TOOLS, handleMcpMessage } from "@/lib/mcp/protocol";
import { resetRateLimitsForTests } from "@/lib/rate-limit";
import { resetTestDatabase } from "@/lib/seed/reset-test-database";

const REDIRECT = "https://oauth-redirect.googleusercontent.com/r/polycal-test";
const VERIFIER = "v".repeat(64);

let directory: string;
let lukeId: string;
let leiaId: string;
let networkId: string;

/** Runs the full OAuth flow and returns the issued tokens. */
async function connect(userId: string, allowWrite = true) {
  const registered = await registerClient({
    redirect_uris: [REDIRECT],
    client_name: "Gemini",
    token_endpoint_auth_method: "client_secret_post",
  });
  const start = await startAuthorization(
    new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: pkceChallenge(VERIFIER),
      code_challenge_method: "S256",
      state: "xyz",
    }),
  );
  if (start.kind !== "consent") throw new Error("expected consent");
  const location = new URL(
    await approveAuthorization({ requestId: start.requestId, userId, networkId, allowWrite }),
  );
  expect(location.searchParams.get("state")).toBe("xyz");
  const form = new URLSearchParams({
    client_id: registered.client_id,
    client_secret: registered.client_secret!,
    grant_type: "authorization_code",
    code: location.searchParams.get("code")!,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
  });
  const client = await authenticateClient(null, form);
  const tokens = await exchangeToken(client, form);
  const principal = (await authenticateAccessToken(tokens.access_token))!;
  return { client, tokens, principal, form };
}

/** Calls an MCP tool and decodes its JSON payload. */
async function call(principal: McpPrincipal, name: string, args: Record<string, unknown> = {}) {
  resetRateLimitsForTests();
  await getDb().delete(rateLimitBuckets);
  const reply = (await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    principal,
  )) as { result: { isError: boolean; content: { text: string }[] } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: reply.result.isError, data: JSON.parse(reply.result.content[0]!.text) as any };
}

/** Calls a tool and asserts success. */
async function ok(principal: McpPrincipal, name: string, args: Record<string, unknown> = {}) {
  const result = await call(principal, name, args);
  expect(result.isError, `${name}: ${JSON.stringify(result.data)}`).toBe(false);
  return result.data;
}

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "polycal-mcp-"));
  process.env.TURSO_DATABASE_URL = `file:${path.join(directory, "mcp.db").replace(/\\/g, "/")}`;
  process.env.AUTH_SECRET ??= "test-secret-test-secret-test-secret";
  process.env.E2E_TEST_MODE = "1";
  delete process.env.TURSO_AUTH_TOKEN;
  resetDbSingleton();
  await ensureDbReady();
  await resetTestDatabase();
  const db = getDb();
  lukeId = (await db.select().from(users).where(eq(users.username, "luke")))[0]!.id;
  leiaId = (await db.select().from(users).where(eq(users.username, "leia")))[0]!.id;
  networkId = (await listConnectableNetworks(lukeId))[0]!.networkId;
}, 60_000);

afterAll(() => {
  resetDbSingleton();
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.E2E_TEST_MODE;
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Temp directory cleanup is best effort.
  }
});

describe("MCP configuration", () => {
  it("only allows approved redirect URIs", () => {
    expect(isAllowedRedirectUri(REDIRECT)).toBe(true);
    expect(isAllowedRedirectUri("https://evil.example.com/r/x")).toBe(false);
    expect(isAllowedRedirectUri("http://oauth-redirect.googleusercontent.com/r/x")).toBe(false);
    expect(isAllowedRedirectUri("https://oauth-redirect.googleusercontent.com/other")).toBe(false);
    expect(isAllowedRedirectUri("http://localhost:6274/oauth/callback")).toBe(true);
  });

  it("normalizes scopes", () => {
    expect(normalizeScope("")).toBe("polycal:read polycal:write");
    expect(normalizeScope("polycal:read")).toBe("polycal:read");
    expect(normalizeScope("polycal:write")).toBe("polycal:read polycal:write");
  });

  it("reads offset-free times in the account timezone", () => {
    expect(toInstant("2027-01-15T19:00", "America/New_York")).toBe("2027-01-16T00:00:00.000Z");
    expect(toInstant("2027-01-15", "UTC")).toBe("2027-01-15T00:00:00.000Z");
    expect(() => toInstant("tomorrow", "UTC")).toThrow();
  });

  it("advertises unique tools with object schemas", () => {
    expect(new Set(MCP_TOOLS.map((tool) => tool.name)).size).toBe(MCP_TOOLS.length);
    for (const tool of MCP_TOOLS) expect(tool.inputSchema.type).toBe("object");
  });
});

describe("MCP OAuth", () => {
  it("rejects unapproved redirect URIs at registration", async () => {
    await expect(registerClient({ redirect_uris: ["https://evil.example.com/cb"] })).rejects.toThrow();
  });

  it("issues, refreshes, and revokes tokens", async () => {
    const { client, tokens, principal, form } = await connect(lukeId);
    expect(principal.userId).toBe(lukeId);
    expect(principal.session.user.isPlatformAdmin).toBe(false);
    await expect(exchangeToken(client, form)).rejects.toThrow();

    const refreshed = await exchangeToken(
      client,
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
    );
    expect(refreshed.refresh_token).toBe(tokens.refresh_token);
    expect((await listConnections(lukeId)).some((c) => c.id === principal.grantId)).toBe(true);

    await revokeToken(client, tokens.refresh_token);
    expect(await authenticateAccessToken(refreshed.access_token)).toBeNull();
  });

  it("rejects a wrong PKCE verifier", async () => {
    const registered = await registerClient({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    const start = await startAuthorization(
      new URLSearchParams({
        client_id: registered.client_id,
        redirect_uri: REDIRECT,
        response_type: "code",
        code_challenge: pkceChallenge(VERIFIER),
        code_challenge_method: "S256",
      }),
    );
    if (start.kind !== "consent") throw new Error("expected consent");
    const location = new URL(
      await approveAuthorization({ requestId: start.requestId, userId: lukeId, networkId, allowWrite: false }),
    );
    const form = new URLSearchParams({
      client_id: registered.client_id,
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      code_verifier: "w".repeat(64),
    });
    await expect(exchangeToken(await authenticateClient(null, form), form)).rejects.toThrow();
  });

  it("invalidates connections when the session version changes", async () => {
    const { tokens } = await connect(leiaId);
    const db = getDb();
    const [leia] = await db.select().from(users).where(eq(users.id, leiaId));
    await db.update(users).set({ sessionVersion: leia!.sessionVersion + 1 }).where(eq(users.id, leiaId));
    expect(await authenticateAccessToken(tokens.access_token)).toBeNull();
  });
});

describe("MCP tools", () => {
  it("hides and blocks write tools on read-only connections", async () => {
    const { principal } = await connect(leiaId, false);
    const list = (await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, principal)) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.some((tool) => tool.name === "create_draft")).toBe(false);
    expect(list.result.tools.some((tool) => tool.name === "list_my_drafts")).toBe(true);
    expect(list.result.tools.some((tool) => tool.name === "get_preferences")).toBe(true);
    await ok(principal, "get_preferences");
    expect((await call(principal, "post_to_feed", { body: "hi" })).isError).toBe(true);
  });

  it("refuses proposals from another network", async () => {
    const { principal } = await connect(lukeId);
    const db = getDb();
    const [network] = await db.select().from(networks).where(eq(networks.id, networkId));
    await db.insert(networks).values({ ...network!, id: "net-other", name: "Other" });
    const now = new Date().toISOString();
    await db.insert(proposals).values({
      id: "prop-other",
      networkId: "net-other",
      title: "Elsewhere",
      proposalType: "event",
      state: "proposed",
      proposerId: lukeId,
      createdAt: now,
      updatedAt: now,
    });
    const result = await call(principal, "cancel_event", { proposalId: "prop-other" });
    expect(result.isError).toBe(true);
    expect(result.data.message).toBe("Proposal not found.");
  });

  it("runs every read tool", async () => {
    const { principal } = await connect(lukeId);
    for (const tool of MCP_TOOLS.filter((t) => t.readOnly && !["check_conflicts", "get_event"].includes(t.name))) {
      await ok(principal, tool.name);
    }
    const people = await ok(principal, "list_people");
    expect(people.people.length).toBeGreaterThan(1);
  });

  it("runs the event lifecycle", async () => {
    const { principal } = await connect(lukeId);
    const day = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const draft = await ok(principal, "create_draft", {
      title: "MCP dinner",
      notes: "keep me",
      timeSlots: [{ start: `${day}T19:00`, end: `${day}T21:00` }],
    });
    const proposalId = draft.proposalId as string;
    await ok(principal, "update_draft", { proposalId, title: "MCP supper" });
    const drafts = await ok(principal, "list_my_drafts");
    const saved = drafts.drafts.find((d: { proposalId: string }) => d.proposalId === proposalId);
    expect(saved.title).toBe("MCP supper");
    expect(saved.notes).toBe("keep me");

    await ok(principal, "check_conflicts", { proposalId });
    await ok(principal, "submit_proposal", { proposalId, confirmConflicts: true });
    const schedule = await ok(principal, "list_schedule", { start: day, end: day });
    expect(schedule.events.some((e: { proposalId: string }) => e.proposalId === proposalId)).toBe(true);
    const conflicts = await ok(principal, "check_conflicts", { start: `${day}T20:00`, end: `${day}T22:00` });
    expect(conflicts.hasConflicts).toBe(true);

    await ok(principal, "rename_event", { proposalId, title: "MCP feast" });
    await ok(principal, "set_event_tentative", { proposalId, tentative: true });
    await ok(principal, "share_event_to_feed", { proposalId });
    await ok(principal, "update_attendees", { proposalId, addOptional: [leiaId] });
    await ok(principal, "return_to_draft", { proposalId });
    await ok(principal, "delete_draft", { proposalId });

    const second = await ok(principal, "create_draft", {
      title: "MCP vote",
      invitees: [{ userId: leiaId }],
      timeSlots: [{ start: `${day}T10:00`, end: `${day}T11:00` }],
    });
    await ok(principal, "submit_proposal", { proposalId: second.proposalId, confirmConflicts: true });
    await ok(principal, "nudge_pending_voters", { proposalId: second.proposalId });
    await ok(principal, "reschedule_event", {
      proposalId: second.proposalId,
      start: `${day}T12:00`,
      end: `${day}T13:00`,
    });
    await ok(principal, "cancel_event", { proposalId: second.proposalId });
  });

  it("runs feed, place, preference, and support tools", async () => {
    const { principal } = await connect(lukeId);
    const post = await ok(principal, "post_to_feed", { body: "Hello from MCP" });
    await ok(principal, "comment_on_feed", { kind: "chat", itemId: post.item.id, body: "A reply" });
    const like = await ok(principal, "toggle_feed_like", { targetType: "chat", targetId: post.item.id });
    expect(like.likedByMe).toBe(true);

    const place = await ok(principal, "create_place", { name: "MCP cabin", address: "1 Road", bedroomCount: 2 });
    await ok(principal, "update_place", { placeId: place.placeId, name: "MCP lodge" });
    const places = await ok(principal, "list_places");
    const updated = places.places.find((p: { placeId: string }) => p.placeId === place.placeId);
    expect(updated.address).toBe("1 Road");

    await ok(principal, "update_profile", { bio: "Testing MCP", theme: "sage" });
    const prefs = await ok(principal, "update_notification_preferences", { quietHoursStart: "22:00" });
    expect(prefs.notifications.quietHoursStart).toBe("22:00");
    await ok(principal, "send_support_message", { message: "Testing support" });
    await ok(principal, "dismiss_all_notifications");
  });

  it("runs partnership, sleeping, attendance, and sync tools", async () => {
    const luke = (await connect(lukeId)).principal;
    const leia = (await connect(leiaId)).principal;
    const han = (await connect("sw-han")).principal;

    const pending = (await ok(han, "list_partnerships")).partnerships.find(
      (p: { isIncoming: boolean }) => p.isIncoming,
    );
    await ok(han, "respond_to_partnership", { partnershipId: pending.id, accept: true });
    await ok(luke, "propose_partnership", { userId: "sw-padme" });

    const day = new Date(Date.now() + 50 * 86_400_000).toISOString().slice(0, 10);
    await ok(luke, "create_sleeping_plan", {
      nights: [{ date: day, partnerIds: ["sw-han"], locationText: "Camp" }],
      confirmConflicts: true,
    });

    const draft = await ok(luke, "create_draft", {
      title: "MCP sync",
      postToFeed: true,
      timeSlots: [{ start: `${day}T09:00`, end: `${day}T10:00` }],
    });
    const proposalId = draft.proposalId as string;
    await ok(luke, "submit_proposal", { proposalId, confirmConflicts: true });

    const feed = await ok(luke, "list_feed", { limit: 50 });
    const milestone = feed.items.find(
      (item: { kind: string; proposalId?: string }) => item.kind === "milestone" && item.proposalId === proposalId,
    );
    await ok(luke, "comment_on_feed", { kind: "milestone", itemId: milestone.id, body: "See you there" });
    await ok(luke, "toggle_feed_like", { targetType: "milestone", targetId: milestone.id });

    const db = getDb();
    const now = new Date().toISOString();
    await db.insert(calendarConnections).values({
      id: "cal-mcp",
      userId: lukeId,
      provider: "ics",
      icsDelivery: "download",
      createdAt: now,
      updatedAt: now,
    });
    await ok(luke, "retry_calendar_sync", { proposalId });
    expect((await ok(luke, "get_calendar_sync_status")).connected).toBe(true);

    await db.insert(proposalInvitees).values({
      id: "pi-mcp",
      proposalId,
      userId: leiaId,
      role: "required",
      voteStatus: "accept",
      createdAt: now,
    });
    await ok(luke, "update_attendees", { proposalId, addRequired: ["sw-han"] });
    const inbox = await ok(leia, "list_notifications");
    await ok(leia, "dismiss_notification", { notificationId: inbox.notifications[0].id });
    await ok(leia, "respond_to_attendee_change", { proposalId, response: "maintain" });
    await ok(leia, "withdraw_acceptance", { proposalId });
  });

  it("shows event details to people who can see the event", async () => {
    const luke = (await connect(lukeId)).principal;
    const leia = (await connect(leiaId)).principal;
    const day = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
    const draft = await ok(luke, "create_draft", {
      title: "MCP detail",
      invitees: [{ userId: leiaId }],
      timeSlots: [{ start: `${day}T18:00`, end: `${day}T19:00` }],
    });
    await ok(luke, "submit_proposal", { proposalId: draft.proposalId, confirmConflicts: true });
    const detail = await ok(leia, "get_event", { proposalId: draft.proposalId });
    expect(detail.title).toBe("MCP detail");
    expect(detail.invitees.some((i: { userId: string }) => i.userId === leiaId)).toBe(true);
    expect((await call(leia, "get_event", { proposalId: "prop-other" })).isError).toBe(true);
  });

  it("hides feed and place notifications from other networks", async () => {
    const db = getDb();
    const now = new Date().toISOString();
    const [network] = await db.select().from(networks).where(eq(networks.id, networkId));
    await db.insert(networks).values({ ...network!, id: "net-second", name: "Second" });
    await db.insert(networkMembers).values({
      id: "nm-luke-second",
      networkId: "net-second",
      userId: lukeId,
      role: "user",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(networkChatMessages).values({
      id: "chat-second",
      networkId: "net-second",
      authorId: lukeId,
      body: "Secret plans",
      createdAt: now,
    });
    await db.insert(userActivityLog).values({
      userId: lukeId,
      action: "notification.feed_chat_reply",
      details: JSON.stringify({ message: "Leia replied: Secret plans", chatMessageId: "chat-second" }),
      eventType: "system",
      createdAt: now,
    });
    const connected = (await connect(lukeId)).principal;
    const inbox = await ok(connected, "list_notifications");
    expect(
      inbox.notifications.some((n: { message: string }) => n.message.includes("Secret plans")),
    ).toBe(false);
  });

  it("ends a connection at its maximum lifetime and removes unused clients", async () => {
    const { principal, client, tokens } = await connect(lukeId);
    const db = getDb();
    const expired = new Date(Date.now() - GRANT_MAX_LIFETIME_MS - 60_000).toISOString();
    await db.update(mcpGrants).set({ createdAt: expired }).where(eq(mcpGrants.id, principal.grantId));
    expect(await authenticateAccessToken(tokens.access_token)).toBeNull();
    await expect(
      exchangeToken(
        client,
        new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
      ),
    ).rejects.toThrow();

    const stale = new Date(Date.now() - UNUSED_CLIENT_TTL_MS - 60_000).toISOString();
    await db.insert(mcpClients).values({
      id: "mcp-client-stale",
      name: "Stale",
      redirectUrisJson: JSON.stringify([REDIRECT]),
      authMethod: "none",
      createdAt: stale,
    });
    await registerClient({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    const left = await db.select().from(mcpClients).where(eq(mcpClients.id, "mcp-client-stale"));
    expect(left).toHaveLength(0);
  });

  it("scopes Message of the Day notices and does not mark events viewed", async () => {
    const db = getDb();
    const now = new Date().toISOString();
    await db.insert(userActivityLog).values([
      {
        userId: lukeId,
        action: "notification.motd",
        details: JSON.stringify({ message: "Network message: other network news", networkId: "net-second", scope: "network" }),
        eventType: "system",
        createdAt: now,
      },
      {
        userId: lukeId,
        action: "notification.motd",
        details: JSON.stringify({ message: "Platform message: everyone", networkId: null, scope: "platform" }),
        eventType: "system",
        createdAt: now,
      },
    ]);
    const luke = (await connect(lukeId)).principal;
    const inbox = await ok(luke, "list_notifications");
    const messages = inbox.notifications.map((n: { message: string }) => n.message);
    expect(messages).not.toContain("Network message: other network news");
    expect(messages).toContain("Platform message: everyone");

    const leia = (await connect(leiaId)).principal;
    const day = new Date(Date.now() + 70 * 86_400_000).toISOString().slice(0, 10);
    const draft = await ok(luke, "create_draft", {
      title: "MCP view check",
      invitees: [{ userId: leiaId }],
      timeSlots: [{ start: `${day}T18:00`, end: `${day}T19:00` }],
    });
    await ok(luke, "submit_proposal", { proposalId: draft.proposalId, confirmConflicts: true });
    await ok(leia, "get_event", { proposalId: draft.proposalId });
    const [row] = await db
      .select({ viewedAt: inviteeTable.viewedAt })
      .from(inviteeTable)
      .where(and(eq(inviteeTable.proposalId, draft.proposalId), eq(inviteeTable.userId, leiaId)));
    expect(row?.viewedAt ?? null).toBeNull();
  });

  it("rejects an invalid profile update without saving anything", async () => {
    const luke = (await connect(lukeId)).principal;
    const before = await ok(luke, "get_preferences");
    const result = await call(luke, "update_profile", { displayName: "Changed Name", bio: "x".repeat(5000) });
    expect(result.isError).toBe(true);
    const after = await ok(luke, "get_preferences");
    expect(after.profile.displayName).toBe(before.profile.displayName);
  });
});
