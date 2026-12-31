import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { createFastSleepProposalAction } from "@/actions/fast-sleep";
import {
  cancelProposalAction,
  createDraftProposalAction,
  deleteDraftProposalAction,
  nudgePendingVotersAction,
  postProposalToFeedAction,
  redraftProposalAction,
  renameProposalAction,
  rescheduleProposalAction,
  respondAttendeeUpdateAction,
  returnProposedToDraftAction,
  revokeResolvedAcceptanceAction,
  setProposalTentativeAction,
  submitProposalAction,
  updateDraftProposalAction,
  updateResolvedAttendeesAction,
} from "@/actions/proposals";
import { parseRecurrenceRule } from "@/actions/proposals/_helpers";
import { draftProposalSchema } from "@/actions/proposals/schemas";
import { getProposalDetailAction } from "@/actions/proposals";
import { getDb } from "@/lib/db/client";
import { proposalInvitees, proposalTimeSlots, proposals } from "@/lib/db/schema";
import { EVENT_ICON_KEYS } from "@/lib/event-icons/registry";
import {
  TIME_HINT,
  assertOrdered,
  isCivilDate,
  requireNetworkMembers,
  requireNetworkPlace,
  requireNetworkProposal,
  toCivilDate,
  toInstant,
} from "@/lib/mcp/guards";
import type { McpPrincipal } from "@/lib/mcp/oauth";
import { ToolError, defineTool, idArg, noInput, proposalIdArg } from "@/lib/mcp/tool";
import { loadNetworkSettings } from "@/lib/networks/settings";
import { parseBatchEntriesJson } from "@/lib/proposals/batch-sleeping";
import { FAST_SLEEPING_MAX_SLOTS } from "@/lib/proposals/fast-sleeping-plan";
import { sleepingDateToStartIso } from "@/lib/proposals/sleeping-schedule";
import { RECURRENCE_COUNT_MAX, RECURRENCE_COUNT_MIN } from "@/lib/validation/clamped-number";
import { LONG_TEXT_MAX, SHORT_TEXT_MAX } from "@/lib/validation/string-limits";

type DraftInput = z.infer<typeof draftProposalSchema>;

const userIdArg = idArg("User ID from list_people.");
const longText = z.string().max(LONG_TEXT_MAX);
const shortText = z.string().max(SHORT_TEXT_MAX);

const slotSchema = z.object({
  start: z.string().describe(`Start. ${TIME_HINT} Use YYYY-MM-DD for all-day and sleeping plans.`),
  end: z.string().optional().describe(`End. ${TIME_HINT}`),
  label: longText.optional().describe("Optional label for this time option."),
});

const draftFields = {
  title: longText.optional().describe("Event title. Sleeping plans are titled automatically."),
  description: longText.optional().describe("Event description."),
  notes: longText.optional().describe("Notes for participants."),
  placeId: idArg("Place ID from list_places.").optional(),
  locationText: shortText.optional().describe("Free-text location when no place ID applies."),
  invitees: z
    .array(
      z.object({
        userId: userIdArg,
        role: z
          .enum(["required", "optional", "booked"])
          .optional()
          .describe("Attendance role. Defaults to required."),
      }),
    )
    .max(100)
    .optional()
    .describe("People to invite. Leave empty for a solo plan."),
  timeSlots: z
    .array(slotSchema)
    .min(1)
    .max(10)
    .optional()
    .describe("When the plan happens. More than one slot creates a poll."),
  isAllDay: z.boolean().optional().describe("Whether this is an all-day event."),
  postingKind: z
    .enum(["proposal", "booking"])
    .optional()
    .describe("proposal asks invitees to vote; booking goes straight onto the calendar."),
  onBehalfOfUserId: userIdArg.optional().describe("Person this booking is for."),
  recurrence: z
    .object({
      pattern: z.enum(["daily", "weekly", "monthly", "yearly"]),
      interval: z.number().int().min(1).max(12).optional().describe("Use 2 with weekly for every other week."),
      count: z.number().int().min(RECURRENCE_COUNT_MIN).max(RECURRENCE_COUNT_MAX).describe("Number of occurrences."),
    })
    .optional()
    .describe("Repeat schedule."),
  reminderOffsetMinutes: z
    .number()
    .int()
    .min(1)
    .max(525600)
    .optional()
    .describe("Minutes before the event to send a reminder."),
  eventIconKey: z.enum(EVENT_ICON_KEYS).optional().describe("Category icon."),
  scheduleColor: z
    .enum(["sage", "sky", "teal", "slate", "olive", "sand"])
    .optional()
    .describe("Color on the schedule."),
  bedroomIndex: z.number().int().min(0).max(19).optional().describe("Bedroom index for a sleeping plan."),
  postToFeed: z.boolean().optional().describe("Whether updates about this plan appear on the feed."),
  tentative: z.boolean().optional().describe("Mark the plan as tentative."),
};

type DraftArgs = z.output<z.ZodObject<typeof draftFields>>;

/** Encodes client time slots the same way the PolyCal composer stores them. */
function encodeSlots(
  slots: z.output<typeof slotSchema>[],
  type: "event" | "sleeping",
  allDay: boolean,
  timezone: string,
): NonNullable<DraftInput["timeSlots"]> {
  return slots.map((slot) => {
    if (type === "sleeping") {
      const startDate = toCivilDate(slot.start, timezone);
      const endDate = slot.end ? toCivilDate(slot.end, timezone) : startDate;
      const startAt = sleepingDateToStartIso(startDate, timezone)!;
      const endAt = endDate === startDate ? undefined : sleepingDateToStartIso(endDate, timezone);
      assertOrdered(startAt, endAt);
      return { startAt, endAt, label: slot.label };
    }
    if (allDay) {
      const startAt = `${toCivilDate(slot.start, timezone)}T12:00:00.000Z`;
      const endAt = slot.end ? `${toCivilDate(slot.end, timezone)}T12:00:00.000Z` : startAt;
      assertOrdered(startAt, endAt);
      return { startAt, endAt, label: slot.label, isAllDay: true };
    }
    const startAt = toInstant(slot.start, timezone);
    const endAt = slot.end ? toInstant(slot.end, timezone, "end") : undefined;
    assertOrdered(startAt, endAt);
    return { startAt, endAt, label: slot.label, isAllDay: false };
  });
}

/** Validates referenced people and fills in default invitee roles. */
async function encodeInvitees(
  principal: McpPrincipal,
  invitees: NonNullable<DraftArgs["invitees"]>,
): Promise<NonNullable<DraftInput["invitees"]>> {
  const others = invitees.filter((invitee) => invitee.userId !== principal.userId);
  await requireNetworkMembers(principal, others.map((invitee) => invitee.userId));
  return others.map((invitee) => ({
    userId: invitee.userId,
    role: invitee.role ?? "required",
  }));
}

/** Loads invitees and time slots for a set of proposals. */
async function loadDraftParts(proposalIds: string[]) {
  if (proposalIds.length === 0) return { invitees: [], slots: [] };
  const db = getDb();
  const invitees = await db
    .select({ proposalId: proposalInvitees.proposalId, userId: proposalInvitees.userId, role: proposalInvitees.role })
    .from(proposalInvitees)
    .where(inArray(proposalInvitees.proposalId, proposalIds));
  const slots = await db
    .select()
    .from(proposalTimeSlots)
    .where(inArray(proposalTimeSlots.proposalId, proposalIds))
    .orderBy(asc(proposalTimeSlots.sortOrder));
  return { invitees, slots };
}

const proposalOnly = z.object({ proposalId: proposalIdArg });

/** Declares a write tool whose only argument is a proposal ID in this network. */
function proposalTool(spec: {
  name: string;
  title: string;
  description: string;
  destructive?: boolean;
  action: (proposalId: string) => Promise<unknown>;
}) {
  return defineTool({
    ...spec,
    input: proposalOnly,
    write: true,
    handler: async ({ proposalId }, p) => {
      await requireNetworkProposal(p, proposalId);
      return spec.action(proposalId);
    },
  });
}

export const proposalTools = [
  defineTool({
    name: "get_event",
    title: "View event details",
    description:
      "Shows one proposal or event you can see: its status, time options, invitees and their votes, and comments.",
    input: proposalOnly,
    handler: async ({ proposalId }, p) => {
      await requireNetworkProposal(p, proposalId);
      const result = await getProposalDetailAction(proposalId, { recordView: false });
      if (!result.ok || !result.detail) throw new ToolError(result.message || "Proposal not found.");
      const d = result.detail;
      return {
        proposalId: d.id,
        title: d.title,
        type: d.proposalType,
        state: d.state,
        description: d.description,
        notes: d.notes,
        proposerId: d.proposerId,
        proposerName: d.proposerName,
        placeId: d.locationId,
        location: d.locationName ?? d.locationText,
        scheduledStartAt: d.scheduledStartAt,
        scheduledEndAt: d.scheduledEndAt,
        isAllDay: d.isAllDay,
        isPoll: d.isPoll,
        atRisk: d.atRisk,
        timeSlots: d.timeSlots.map((slot) => ({
          timeSlotId: slot.id,
          start: slot.startAt,
          end: slot.endAt,
          label: slot.label,
        })),
        invitees: d.invitees.map((invitee) => ({
          userId: invitee.userId,
          displayName: invitee.displayName,
          role: invitee.role,
          vote: invitee.voteStatus,
        })),
        comments: d.comments.map((comment) => ({
          commentId: comment.id,
          author: comment.authorName,
          body: comment.body,
          createdAt: comment.createdAt,
        })),
        youCan: {
          edit: d.canEdit,
          vote: d.canVote,
          comment: d.canComment,
          cancel: d.canCancel,
          manageAttendees: d.canManageAttendees,
        },
      };
    },
  }),
  defineTool({
    name: "list_my_drafts",
    title: "List my drafts",
    description: "Lists your unsubmitted proposal drafts so you can edit, submit, or delete them.",
    input: noInput,
    readOnly: true,
    handler: async (_args, p) => {
      const drafts = await getDb()
        .select()
        .from(proposals)
        .where(
          and(
            eq(proposals.networkId, p.networkId),
            eq(proposals.proposerId, p.userId),
            eq(proposals.state, "draft"),
          ),
        )
        .orderBy(desc(proposals.updatedAt))
        .limit(50);
      const { invitees, slots } = await loadDraftParts(drafts.map((d) => d.id));
      return {
        drafts: drafts.map((d) => ({
          proposalId: d.id,
          title: d.title,
          type: d.proposalType,
          description: d.description,
          notes: d.notes,
          placeId: d.locationId,
          locationText: d.locationText,
          postingKind: d.postingKind,
          isAllDay: d.isAllDay,
          tentative: d.tentative,
          invitees: invitees
            .filter((i) => i.proposalId === d.id)
            .map(({ userId, role }) => ({ userId, role })),
          timeSlots: slots
            .filter((s) => s.proposalId === d.id)
            .map((s) => ({ start: s.startAt, end: s.endAt, label: s.label })),
        })),
      };
    },
  }),
  defineTool({
    name: "create_draft",
    title: "Create a proposal draft",
    description:
      "Creates a draft event or sleeping plan. Nothing is sent to anyone until you call submit_proposal.",
    write: true,
    input: z.object({
      type: z.enum(["event", "sleeping"]).optional().describe("Kind of plan. Defaults to event."),
      ...draftFields,
    }),
    handler: async (args, p) => {
      const type = args.type ?? "event";
      if (type === "event" && !args.title?.trim()) throw new ToolError("title is required.");
      const settings = await loadNetworkSettings(p.networkId);
      const postingKind =
        args.postingKind ?? (settings?.schedulingPosting === "bookings_only" ? "booking" : "proposal");
      const invitees = await encodeInvitees(p, args.invitees ?? []);
      const allDay = type === "event" && Boolean(args.isAllDay);
      const timeSlots = args.timeSlots ? encodeSlots(args.timeSlots, type, allDay, p.timezone) : undefined;
      return createDraftProposalAction({
        title: args.title?.trim() || "Sleeping plan",
        description: args.description,
        notes: args.notes,
        proposalType: type,
        locationId: args.placeId,
        locationText: args.locationText,
        invitees,
        intentionalSolo: invitees.length === 0,
        timeSlots,
        isPoll: type === "event" && (timeSlots?.length ?? 0) > 1,
        isAllDay: allDay,
        postingKind,
        onBehalfOfUserId: args.onBehalfOfUserId,
        isRecurring: Boolean(args.recurrence),
        recurrenceRule: args.recurrence
          ? { ...args.recurrence, interval: args.recurrence.interval ?? 1 }
          : undefined,
        reminderOffsetMinutes: args.reminderOffsetMinutes,
        eventIconKey: args.eventIconKey,
        scheduleColor: args.scheduleColor,
        bedroomIndex: args.bedroomIndex,
        postToFeed: args.postToFeed,
        tentative: args.tentative,
      });
    },
  }),
  defineTool({
    name: "update_draft",
    title: "Edit a proposal draft",
    description: "Edits one of your drafts. Fields you leave out keep their current values.",
    write: true,
    input: z.object({ proposalId: proposalIdArg, ...draftFields }),
    handler: async (args, p) => {
      const draft = await requireNetworkProposal(p, args.proposalId);
      if (draft.state !== "draft" || draft.proposerId !== p.userId) {
        throw new ToolError("Draft not found.");
      }
      if (draft.proposalType === "fast_sleep") throw new ToolError("Edit this draft in the PolyCal app.");
      const type = draft.proposalType;
      const { invitees: currentInvitees, slots: currentSlots } = await loadDraftParts([draft.id]);
      const postingKind = args.postingKind ?? draft.postingKind;
      const invitees = args.invitees
        ? await encodeInvitees(p, args.invitees)
        : currentInvitees.map(({ userId, role }) => ({ userId, role }));
      const allDay = type === "event" && (args.isAllDay ?? draft.isAllDay);
      if (args.isAllDay !== undefined && allDay !== draft.isAllDay && !args.timeSlots && currentSlots.length) {
        throw new ToolError("Provide timeSlots when changing isAllDay.");
      }
      const timeSlots = args.timeSlots ? encodeSlots(args.timeSlots, type, allDay, p.timezone) : undefined;
      const recurrence = args.recurrence
        ? { ...args.recurrence, interval: args.recurrence.interval ?? 1 }
        : (parseRecurrenceRule(draft.recurrenceRule) ?? undefined);
      const locationChanged = args.placeId !== undefined || args.locationText !== undefined;
      const iconKey = EVENT_ICON_KEYS.find((key) => key === draft.eventIconKey);

      return updateDraftProposalAction({
        proposalId: draft.id,
        title: args.title ?? draft.title,
        description: args.description ?? draft.description ?? undefined,
        notes: args.notes ?? draft.notes ?? undefined,
        proposalType: type,
        locationId: locationChanged ? args.placeId : (draft.locationId ?? undefined),
        locationText: locationChanged ? args.locationText : (draft.locationText ?? undefined),
        invitees,
        intentionalSolo: args.invitees ? invitees.length === 0 : draft.intentionalSolo,
        timeSlots,
        isPoll: timeSlots ? type === "event" && timeSlots.length > 1 : draft.isPoll,
        isAllDay: allDay,
        postingKind,
        onBehalfOfUserId: args.onBehalfOfUserId ?? draft.onBehalfOfUserId,
        isRecurring: Boolean(recurrence),
        recurrenceRule: recurrence,
        reminderOffsetMinutes: args.reminderOffsetMinutes ?? draft.reminderOffsetMinutes,
        eventIconKey: args.eventIconKey ?? iconKey ?? null,
        scheduleColor: args.scheduleColor ?? (draft.scheduleColor as DraftInput["scheduleColor"]),
        bedroomIndex: args.bedroomIndex ?? draft.bedroomIndex ?? undefined,
        postToFeed: args.postToFeed ?? draft.postToFeed,
        tentative: args.tentative ?? draft.tentative,
        ...(draft.isBatchSleeping
          ? { isBatchSleeping: true, batchEntries: parseBatchEntriesJson(draft.batchEntriesJson) }
          : {}),
      });
    },
  }),
  defineTool({
    name: "submit_proposal",
    title: "Submit a proposal",
    description:
      "Submits a draft to its invitees. If conflicts are reported, call again with confirmConflicts true to submit anyway.",
    write: true,
    input: z.object({
      proposalId: proposalIdArg,
      confirmConflicts: z.boolean().optional().describe("Submit even when there are conflicts."),
    }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      return submitProposalAction(args.proposalId, args.confirmConflicts ?? false);
    },
  }),
  proposalTool({
    name: "nudge_pending_voters",
    title: "Nudge people who haven't voted",
    description: "Reminds invitees who have not voted on a proposal yet.",
    action: nudgePendingVotersAction,
  }),
  defineTool({
    name: "create_sleeping_plan",
    title: "Create a quick sleeping plan",
    description:
      "Creates a confirmed quick sleeping plan for one or more nights without a vote. If conflicts are reported, call again with confirmConflicts true.",
    write: true,
    input: z.object({
      nights: z
        .array(
          z.object({
            date: z.string().describe("Night date as YYYY-MM-DD."),
            partnerIds: z.array(userIdArg).max(20).optional().describe("Partners for this night. Empty means solo."),
            placeId: idArg("Place ID from list_places.").optional(),
            locationText: shortText.optional().describe("Free-text location."),
            note: longText.optional().describe("Note for this night."),
          }),
        )
        .min(1)
        .max(FAST_SLEEPING_MAX_SLOTS),
      notes: longText.optional().describe("Notes for the whole plan."),
      confirmConflicts: z.boolean().optional().describe("Create even when there are conflicts."),
    }),
    handler: async (args, p) => {
      for (const night of args.nights) {
        if (!isCivilDate(night.date)) throw new ToolError(`Invalid date "${night.date}". Use YYYY-MM-DD.`);
        if (night.placeId) await requireNetworkPlace(p, night.placeId);
      }
      await requireNetworkMembers(p, args.nights.flatMap((night) => night.partnerIds ?? []));
      return createFastSleepProposalAction({
        rows: args.nights.map((night) => ({
          nightDate: night.date,
          inviteeUserIds: night.partnerIds ?? [],
          locationId: night.placeId,
          locationText: night.locationText,
          comment: night.note,
          intentionalSolo: !night.partnerIds?.length,
          isConfigured: true,
        })),
        notes: args.notes,
        confirm: args.confirmConflicts ?? false,
      });
    },
  }),
  defineTool({
    name: "reschedule_event",
    title: "Reschedule an event",
    description:
      "Moves a proposed event to a new time. PolyCal only allows network admins to do this; proposers can use return_to_draft and update_draft.",
    write: true,
    input: z.object({
      proposalId: proposalIdArg,
      start: z.string().describe(`New start. ${TIME_HINT}`),
      end: z.string().optional().describe(`New end. ${TIME_HINT}`),
    }),
    handler: async (args, p) => {
      const proposal = await requireNetworkProposal(p, args.proposalId);
      const type = proposal.proposalType === "event" ? "event" : "sleeping";
      const [slot] = encodeSlots([{ start: args.start, end: args.end }], type, proposal.isAllDay, p.timezone);
      return rescheduleProposalAction({
        proposalId: proposal.id,
        scheduledStartAt: slot!.startAt,
        scheduledEndAt: slot!.endAt,
        isAllDay: proposal.isAllDay,
      });
    },
  }),
  defineTool({
    name: "cancel_event",
    title: "Cancel an event",
    description: "Cancels a proposed or confirmed event.",
    write: true,
    destructive: true,
    input: z.object({
      proposalId: proposalIdArg,
      scope: z
        .enum(["occurrence", "series"])
        .optional()
        .describe("For recurring events, cancel one occurrence or the whole series. Defaults to occurrence."),
    }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      return cancelProposalAction(args.proposalId, args.scope ?? "occurrence");
    },
  }),
  defineTool({
    name: "rename_event",
    title: "Rename an event",
    description: "Changes the title of an event.",
    write: true,
    input: z.object({ proposalId: proposalIdArg, title: longText.min(1).describe("New title.") }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      return renameProposalAction(args);
    },
  }),
  defineTool({
    name: "set_event_tentative",
    title: "Mark an event tentative",
    description: "Marks an event as tentative or clears that mark.",
    write: true,
    input: z.object({
      proposalId: proposalIdArg,
      tentative: z.boolean().describe("true to mark tentative, false to clear it."),
    }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      return setProposalTentativeAction(args);
    },
  }),
  defineTool({
    name: "update_attendees",
    title: "Update event attendees",
    description: "Adds or removes attendees on a confirmed event.",
    write: true,
    input: z.object({
      proposalId: proposalIdArg,
      addRequired: z.array(userIdArg).max(100).optional().describe("People to add as required."),
      addOptional: z.array(userIdArg).max(100).optional().describe("People to add as optional."),
      addBooked: z.array(userIdArg).max(100).optional().describe("People to add as booked."),
      removeUserIds: z.array(userIdArg).max(100).optional().describe("People to remove."),
    }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      await requireNetworkMembers(p, [
        ...(args.addRequired ?? []),
        ...(args.addOptional ?? []),
        ...(args.addBooked ?? []),
      ]);
      return updateResolvedAttendeesAction(args);
    },
  }),
  defineTool({
    name: "respond_to_attendee_change",
    title: "Respond to an attendee change",
    description: "Keeps or declines your attendance after an event's attendees changed.",
    write: true,
    input: z.object({
      proposalId: proposalIdArg,
      response: z.enum(["maintain", "decline"]).describe("maintain keeps your attendance; decline drops it."),
    }),
    handler: async (args, p) => {
      await requireNetworkProposal(p, args.proposalId);
      return respondAttendeeUpdateAction(args);
    },
  }),
  proposalTool({
    name: "withdraw_acceptance",
    title: "Withdraw my acceptance",
    description: "Withdraws your acceptance of a confirmed event.",
    destructive: true,
    action: revokeResolvedAcceptanceAction,
  }),
  defineTool({
    name: "return_to_draft",
    title: "Turn an event back into a draft",
    description: "Moves a proposed or confirmed event back to your drafts so it can be edited.",
    write: true,
    input: proposalOnly,
    handler: async ({ proposalId }, p) => {
      const proposal = await requireNetworkProposal(p, proposalId);
      return proposal.state === "proposed"
        ? returnProposedToDraftAction(proposalId)
        : redraftProposalAction(proposalId);
    },
  }),
  defineTool({
    name: "delete_draft",
    title: "Delete a draft",
    description: "Permanently deletes one of your drafts.",
    write: true,
    destructive: true,
    input: proposalOnly,
    handler: async ({ proposalId }, p) => {
      const draft = await requireNetworkProposal(p, proposalId);
      if (draft.proposerId !== p.userId) throw new ToolError("Draft not found.");
      return deleteDraftProposalAction(proposalId);
    },
  }),
  proposalTool({
    name: "share_event_to_feed",
    title: "Share an event to the feed",
    description: "Posts a confirmed event to the network feed.",
    action: postProposalToFeedAction,
  }),
];
