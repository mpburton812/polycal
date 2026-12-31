import { inArray } from "drizzle-orm";
import { z } from "zod";

import { getCalendarConnectionAction } from "@/actions/calendar";
import { listFeedItemsAction } from "@/actions/feed";
import { listMyNetworksAction } from "@/actions/networks";
import { getNotificationInboxAction, type NotificationItem } from "@/actions/notifications";
import { listPartnershipsForUserAction } from "@/actions/partnerships";
import { listPlacesAction } from "@/actions/places";
import { checkProposalConflictsAction } from "@/actions/proposals";
import { listScheduleEventsAction, type ScheduleEvent } from "@/actions/schedule";
import { listPeopleAction } from "@/actions/users";
import { getDb } from "@/lib/db/client";
import {
  locations,
  networkChatMessages,
  proposals,
  sleepingPartnerships,
} from "@/lib/db/schema";
import {
  TIME_HINT,
  assertOrdered,
  requireNetworkMembers,
  requireNetworkProposal,
  toInstant,
} from "@/lib/mcp/guards";
import type { McpPrincipal } from "@/lib/mcp/oauth";
import { ToolError, defineTool, idArg, noInput, proposalIdArg } from "@/lib/mcp/tool";
import { getActiveMotdForScope } from "@/lib/motd/service";
import { listActiveMemberships } from "@/lib/networks/membership";
import {
  partnershipIdFromNotificationMetadata,
  proposalIdFromNotificationMetadata,
} from "@/lib/notifications-inbox";
import { widenConflictWindow } from "@/lib/proposals/conflict-windows";
import { isSleepingLikeType } from "@/lib/proposals/sleeping-like";
import { intervalsOverlap } from "@/lib/schedule/dates";

const DAY_MS = 24 * 60 * 60_000;
const MAX_RANGE_DAYS = 93;

/** Trims a schedule event to the fields an assistant needs. */
function scheduleView(event: ScheduleEvent) {
  return {
    proposalId: event.proposalId,
    occurrenceProposalId: event.occurrenceProposalId,
    title: event.title,
    startAt: event.startAt,
    endAt: event.endAt,
    type: event.proposalType,
    state: event.state,
    proposerId: event.proposerId,
    proposerName: event.proposerName,
    location: event.locationName,
    participantIds: event.participantIds,
    participantNames: event.participantNames,
    isAllDay: event.isAllDay,
    isTentative: event.isTentative,
    isPoll: event.isPoll,
    slotLabel: event.slotLabel,
    atRisk: event.atRisk,
    hasOverlap: event.hasOverlap,
    isMasked: event.isContentMasked,
  };
}

/** Loads schedule events for a range or raises the action's error. */
async function loadSchedule(rangeStart: string, rangeEnd: string): Promise<ScheduleEvent[]> {
  const result = await listScheduleEventsAction({ rangeStart, rangeEnd });
  if (!result.ok) throw new ToolError(result.message);
  return result.payload.events;
}

/**
 * Returns inbox items that belong to the connected network. The inbox itself
 * is account-wide, so items linked to another network are filtered out.
 */
export async function loadNetworkInbox(principal: McpPrincipal): Promise<NotificationItem[]> {
  // Load well past the 50-item inbox so other networks' rows cannot crowd this one out.
  const inbox = await getNotificationInboxAction(500);
  const db = getDb();

  const linkedId = (item: NotificationItem) =>
    proposalIdFromNotificationMetadata(item.metadata) ??
    partnershipIdFromNotificationMetadata(item.metadata) ??
    stringField(item.metadata, "chatMessageId") ??
    stringField(item.metadata, "placeId");
  const idsFor = (extract: (item: NotificationItem) => string | null) =>
    inbox.items.map(extract).filter((id): id is string => Boolean(id));

  const proposalIds = idsFor((item) => proposalIdFromNotificationMetadata(item.metadata));
  const partnershipIds = idsFor((item) => partnershipIdFromNotificationMetadata(item.metadata));
  const chatIds = idsFor((item) => stringField(item.metadata, "chatMessageId"));
  const placeIds = idsFor((item) => stringField(item.metadata, "placeId"));

  const rows = await Promise.all([
    proposalIds.length
      ? db
          .select({ id: proposals.id, networkId: proposals.networkId })
          .from(proposals)
          .where(inArray(proposals.id, proposalIds))
      : [],
    partnershipIds.length
      ? db
          .select({ id: sleepingPartnerships.id, networkId: sleepingPartnerships.networkId })
          .from(sleepingPartnerships)
          .where(inArray(sleepingPartnerships.id, partnershipIds))
      : [],
    chatIds.length
      ? db
          .select({ id: networkChatMessages.id, networkId: networkChatMessages.networkId })
          .from(networkChatMessages)
          .where(inArray(networkChatMessages.id, chatIds))
      : [],
    placeIds.length
      ? db
          .select({ id: locations.id, networkId: locations.networkId })
          .from(locations)
          .where(inArray(locations.id, placeIds))
      : [],
  ]);
  const networkById = new Map(rows.flat().map((row) => [row.id, row.networkId]));
  const singleNetwork = (await listActiveMemberships(principal.userId)).length <= 1;

  return inbox.items
    .filter((item) => {
      const metadataNetwork = stringField(item.metadata, "networkId");
      if (metadataNetwork) return metadataNetwork === principal.networkId;
      const linked = linkedId(item);
      if (!linked) return true;
      // A deleted target cannot be attributed, so only single-network users see it.
      if (!networkById.has(linked)) return singleNetwork;
      return networkById.get(linked) === principal.networkId;
    })
    .slice(0, 50);
}

/** Reads a string metadata field. */
function stringField(metadata: Record<string, unknown>, key: string): string | null {
  return typeof metadata[key] === "string" ? (metadata[key] as string) : null;
}

export const readTools = [
  defineTool({
    name: "get_connection",
    title: "Get connection info",
    description: "Shows the PolyCal user, network, timezone, and access level for this connection.",
    input: noInput,
    handler: async (_args, p) => ({
      userId: p.userId,
      displayName: p.displayName,
      networkId: p.networkId,
      networkName: p.networkName,
      timezone: p.timezone,
      access: p.canWrite ? "read and write" : "read only",
    }),
  }),
  defineTool({
    name: "list_schedule",
    title: "View schedule",
    description: `Lists schedule events in a date range of up to ${MAX_RANGE_DAYS} days. Defaults to the next 7 days.`,
    input: z.object({
      start: z.string().optional().describe(`Range start. ${TIME_HINT}`),
      end: z.string().optional().describe(`Range end. ${TIME_HINT}`),
      onlyMine: z.boolean().optional().describe("Only include events you are part of."),
    }),
    handler: async (args, p) => {
      const start = args.start ? toInstant(args.start, p.timezone) : new Date().toISOString();
      const end = args.end
        ? toInstant(args.end, p.timezone, "end")
        : new Date(Date.parse(start) + 7 * DAY_MS).toISOString();
      assertOrdered(start, end);
      if (Date.parse(end) - Date.parse(start) > MAX_RANGE_DAYS * DAY_MS) {
        throw new ToolError(`Choose a range of ${MAX_RANGE_DAYS} days or fewer.`);
      }
      const events = await loadSchedule(start, end);
      const visible = args.onlyMine
        ? events.filter((e) => e.proposerId === p.userId || e.participantIds.includes(p.userId))
        : events;
      return { timezone: p.timezone, start, end, events: visible.map(scheduleView) };
    },
  }),
  defineTool({
    name: "check_conflicts",
    title: "Check scheduling conflicts",
    description:
      "Checks for scheduling conflicts. Pass proposalId to check one of your drafts, or pass start and end to find overlapping events on the schedule.",
    input: z.object({
      proposalId: proposalIdArg.optional(),
      start: z.string().optional().describe(`Start of the time to check. ${TIME_HINT}`),
      end: z.string().optional().describe(`End of the time to check. ${TIME_HINT}`),
      type: z.enum(["event", "sleeping"]).optional().describe("Kind of plan. Defaults to event."),
      userIds: z
        .array(idArg("User ID from list_people."))
        .max(50)
        .optional()
        .describe("People to check. Defaults to you."),
    }),
    handler: async (args, p) => {
      if (args.proposalId) {
        await requireNetworkProposal(p, args.proposalId);
        return checkProposalConflictsAction(args.proposalId);
      }
      if (!args.start) throw new ToolError("Provide proposalId, or start and end.");
      const type = args.type ?? "event";
      const start = toInstant(args.start, p.timezone);
      const end = args.end
        ? toInstant(args.end, p.timezone, "end")
        : type === "sleeping"
          ? start
          : new Date(Date.parse(start) + 60 * 60_000).toISOString();
      assertOrdered(start, end);
      if (Date.parse(end) - Date.parse(start) > MAX_RANGE_DAYS * DAY_MS) {
        throw new ToolError(`Choose a range of ${MAX_RANGE_DAYS} days or fewer.`);
      }
      const people = args.userIds?.length ? args.userIds : [p.userId];
      await requireNetworkMembers(p, people);

      const target = widenConflictWindow(start, end, type, false, p.timezone);
      const events = await loadSchedule(
        new Date(Date.parse(start) - DAY_MS).toISOString(),
        new Date(Date.parse(end) + DAY_MS).toISOString(),
      );
      const conflicts = events.filter((event) => {
        if (event.state === "archived") return false;
        const sleeping = isSleepingLikeType(event.proposalType);
        if (sleeping !== (type === "sleeping")) return false;
        const involved = new Set([event.proposerId, ...event.participantIds]);
        if (!people.some((id) => involved.has(id))) return false;
        const other = widenConflictWindow(
          event.startAt,
          event.endAt,
          sleeping ? "sleeping" : "event",
          event.isAllDay,
          p.timezone,
        );
        return intervalsOverlap(target.start, target.end, other.start, other.end);
      });
      return { hasConflicts: conflicts.length > 0, conflicts: conflicts.map(scheduleView) };
    },
  }),
  defineTool({
    name: "list_notifications",
    title: "Read notification inbox",
    description: "Lists your undismissed PolyCal notifications.",
    input: noInput,
    handler: async (_args, p) => {
      const items = await loadNetworkInbox(p);
      return { count: items.length, notifications: items };
    },
  }),
  defineTool({
    name: "list_people",
    title: "List people",
    description: "Lists the people in the connected network with their user IDs.",
    input: noInput,
    handler: async () => ({
      people: (await listPeopleAction()).map((person) => ({
        userId: person.id,
        displayName: person.displayName,
        username: person.username,
        role: person.role,
        bio: person.profileBio,
      })),
    }),
  }),
  defineTool({
    name: "list_places",
    title: "List places",
    description: "Lists the places in the connected network with their place IDs and residents.",
    input: noInput,
    handler: async () => ({
      places: (await listPlacesAction()).map((place) => ({
        placeId: place.id,
        name: place.name,
        address: place.address,
        bedroomCount: place.bedroomCount,
        bedroomNames: place.bedroomNames,
        residents: place.residents.map((r) => ({
          userId: r.userId,
          displayName: r.displayName,
          role: r.placeRole,
          status: r.status,
        })),
      })),
    }),
  }),
  defineTool({
    name: "list_feed",
    title: "Read the feed",
    description: "Lists recent posts and event updates on the network feed.",
    input: z.object({
      limit: z.number().int().min(1).max(50).optional().describe("Number of items. Defaults to 20."),
      cursor: z.string().max(512).optional().describe("nextCursor from a previous call for older items."),
    }),
    handler: async (args) => {
      const result = await listFeedItemsAction(args);
      if (!result.ok) return result;
      return {
        ok: true,
        activeEvents: result.activeEvents,
        items: result.items,
        nextCursor: result.nextCursor ?? null,
      };
    },
  }),
  defineTool({
    name: "list_partnerships",
    title: "View partnerships",
    description: "Lists your sleeping partnerships and pending partnership requests in this network.",
    input: noInput,
    handler: async (_args, p) => ({ partnerships: await listPartnershipsForUserAction(p.userId) }),
  }),
  defineTool({
    name: "list_networks",
    title: "List my networks",
    description:
      "Lists the PolyCal networks you belong to. This connection can only act in the connected network.",
    input: noInput,
    handler: async (_args, p) => ({
      networks: (await listMyNetworksAction()).map((network) => ({
        ...network,
        connected: network.networkId === p.networkId,
      })),
    }),
  }),
  defineTool({
    name: "get_message_of_the_day",
    title: "Read the Message of the Day",
    description: "Returns the active platform and network Messages of the Day.",
    input: noInput,
    handler: async (_args, p) => {
      const db = getDb();
      const found = [
        await getActiveMotdForScope(db, "platform", null),
        await getActiveMotdForScope(db, "network", p.networkId),
      ];
      return {
        messages: found
          .filter((motd) => motd !== null)
          .map((motd) => ({
            scope: motd.scope,
            body: motd.body,
            createdAt: motd.createdAt,
            endsAt: motd.endsAt,
          })),
      };
    },
  }),
  defineTool({
    name: "get_calendar_sync_status",
    title: "Check calendar sync status",
    description: "Shows whether your Google Calendar or iCal sync is connected and working.",
    input: noInput,
    handler: async () => {
      const connection = await getCalendarConnectionAction();
      return {
        connected: connection.configured,
        provider: connection.provider,
        status: connection.status,
        calendarSelected: Boolean(connection.googleCalendarId),
        icsDelivery: connection.icsDelivery,
      };
    },
  }),
];
