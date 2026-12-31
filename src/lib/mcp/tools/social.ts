import { eq } from "drizzle-orm";
import { z } from "zod";

import { retryProposalCalendarSyncAction } from "@/actions/calendar";
import {
  postNetworkChatCommentAction,
  postNetworkChatMessageAction,
  toggleFeedLikeAction,
} from "@/actions/feed";
import { dismissNotificationAction } from "@/actions/notifications";
import { proposePartnershipAction, respondPartnershipAction } from "@/actions/partnerships";
import { createPlaceAction, updatePlaceAction } from "@/actions/places";
import {
  getNotificationPrefsAction,
  updateDisplayNameAction,
  updateNotificationPrefsAction,
  updateProfileBioAction,
  updateProfilePreferencesAction,
} from "@/actions/profile";
import { addProposalCommentAction, getProposalDetailAction } from "@/actions/proposals";
import { submitSupportMessageAction } from "@/actions/support-message";
import { AVATAR_OPTIONS } from "@/lib/constants/avatars";
import { USER_THEME_IDS } from "@/lib/constants/themes";
import { getDb } from "@/lib/db/client";
import {
  networkChatComments,
  networkChatMessages,
  proposalComments,
  proposalStateLog,
  users,
} from "@/lib/db/schema";
import { isFeedEnabledForNetwork } from "@/lib/feed/feed-enabled";
import { FEED_LIKE_TARGET_TYPES, type FeedLikeTargetType } from "@/lib/feed/likes";
import { FEED_MILESTONE_ACTIONS } from "@/lib/feed/types";
import { requireNetworkPlace, requireNetworkProposal } from "@/lib/mcp/guards";
import type { McpPrincipal } from "@/lib/mcp/oauth";
import { ToolError, defineTool, idArg, noInput, proposalIdArg } from "@/lib/mcp/tool";
import { loadNetworkInbox } from "@/lib/mcp/tools/read";
import { PROFILE_BIO_MAX_LENGTH, profileBioSchema } from "@/lib/users/profile-bio";
import { BEDROOM_COUNT_MAX, BEDROOM_COUNT_MIN } from "@/lib/validation/clamped-number";
import { LONG_TEXT_MAX, SHORT_TEXT_MAX } from "@/lib/validation/string-limits";

const body = z.string().trim().min(1).max(LONG_TEXT_MAX).describe("Text to post.");
const clock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM.")
  .nullable();

/** Requires the feed to be enabled for the connected network. */
async function requireFeed(principal: McpPrincipal): Promise<void> {
  if (!(await isFeedEnabledForNetwork(principal.networkId))) {
    throw new ToolError("Feed is disabled for this network.");
  }
}

/** Loads a feed milestone in this network whose proposal the user can see. */
async function requireVisibleMilestone(principal: McpPrincipal, milestoneId: string) {
  const [row] = await getDb()
    .select()
    .from(proposalStateLog)
    .where(eq(proposalStateLog.id, milestoneId))
    .limit(1);
  if (!row || row.deletedAt || !(FEED_MILESTONE_ACTIONS as readonly string[]).includes(row.action)) {
    throw new ToolError("Feed item not found.");
  }
  const proposal = await requireNetworkProposal(principal, row.proposalId);
  if (!proposal.postToFeed) throw new ToolError("Feed item not found.");
  const detail = await getProposalDetailAction(proposal.id, { recordView: false });
  if (!detail.ok || !detail.detail) throw new ToolError("Feed item not found.");
  return proposal;
}

/** Confirms a like target belongs to the connected network. */
async function requireLikeTarget(
  principal: McpPrincipal,
  targetType: FeedLikeTargetType,
  targetId: string,
): Promise<void> {
  const db = getDb();
  if (targetType === "milestone") {
    await requireVisibleMilestone(principal, targetId);
    return;
  }
  if (targetType === "proposal_comment") {
    const [comment] = await db
      .select({ proposalId: proposalComments.proposalId })
      .from(proposalComments)
      .where(eq(proposalComments.id, targetId))
      .limit(1);
    if (!comment) throw new ToolError("Feed item not found.");
    const proposal = await requireNetworkProposal(principal, comment.proposalId);
    const detail = await getProposalDetailAction(proposal.id, { recordView: false });
    if (!proposal.postToFeed || !detail.ok || !detail.detail) throw new ToolError("Feed item not found.");
    return;
  }
  let messageId = targetId;
  if (targetType === "chat_comment") {
    const [comment] = await db
      .select({ messageId: networkChatComments.messageId })
      .from(networkChatComments)
      .where(eq(networkChatComments.id, targetId))
      .limit(1);
    if (!comment) throw new ToolError("Feed item not found.");
    messageId = comment.messageId;
  }
  const [message] = await db
    .select({ networkId: networkChatMessages.networkId })
    .from(networkChatMessages)
    .where(eq(networkChatMessages.id, messageId))
    .limit(1);
  if (message?.networkId !== principal.networkId) throw new ToolError("Feed item not found.");
}

const placeFields = {
  name: z.string().trim().min(1).max(LONG_TEXT_MAX).describe("Place name."),
  address: z.string().max(SHORT_TEXT_MAX).optional().describe("Street address."),
  description: z.string().max(LONG_TEXT_MAX).optional().describe("Description of the place."),
  bedroomCount: z.number().int().min(BEDROOM_COUNT_MIN).max(BEDROOM_COUNT_MAX).describe("Number of bedrooms."),
  bedroomNames: z
    .array(z.string().trim().min(1).max(LONG_TEXT_MAX))
    .max(BEDROOM_COUNT_MAX)
    .optional()
    .describe("Names for each bedroom."),
};

/** Parses stored bedroom names. */
function storedBedroomNames(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "") : undefined;
  } catch {
    return undefined;
  }
}

/** Loads the signed-in user's editable profile fields. */
async function loadProfile(userId: string) {
  const [row] = await getDb()
    .select({
      displayName: users.displayName,
      bio: users.profileBio,
      avatarKey: users.avatarKey,
      theme: users.theme,
      timezone: users.timezone,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new ToolError("Profile not found.");
  return row;
}

export const socialTools = [
  defineTool({
    name: "dismiss_notification",
    title: "Dismiss a notification",
    description: "Dismisses one notification from your inbox.",
    write: true,
    input: z.object({
      notificationId: z.number().int().positive().describe("Notification id from list_notifications."),
    }),
    handler: async ({ notificationId }, p) => {
      const inbox = await loadNetworkInbox(p);
      if (!inbox.some((item) => item.id === notificationId)) throw new ToolError("Notification not found.");
      return dismissNotificationAction(notificationId);
    },
  }),
  defineTool({
    name: "dismiss_all_notifications",
    title: "Dismiss all notifications",
    description: "Dismisses every notification currently shown by list_notifications.",
    write: true,
    destructive: true,
    input: noInput,
    handler: async (_args, p) => {
      const inbox = await loadNetworkInbox(p);
      for (const item of inbox) await dismissNotificationAction(item.id);
      return { ok: true, dismissed: inbox.length };
    },
  }),
  defineTool({
    name: "post_to_feed",
    title: "Post to the feed",
    description: "Posts a message to the network feed.",
    write: true,
    input: z.object({ body }),
    handler: async (args) => postNetworkChatMessageAction({ body: args.body, imageIds: [] }),
  }),
  defineTool({
    name: "comment_on_feed",
    title: "Comment on the feed",
    description: "Adds a comment to a feed post or event update.",
    write: true,
    input: z.object({
      kind: z.enum(["chat", "milestone"]).describe("The kind of the feed item from list_feed."),
      itemId: idArg("The id of the feed item from list_feed."),
      body,
    }),
    handler: async (args, p) => {
      await requireFeed(p);
      if (args.kind === "chat") {
        return postNetworkChatCommentAction({ messageId: args.itemId, body: args.body, imageIds: [] });
      }
      const proposal = await requireVisibleMilestone(p, args.itemId);
      return addProposalCommentAction({ proposalId: proposal.id, body: args.body });
    },
  }),
  defineTool({
    name: "toggle_feed_like",
    title: "Like or unlike on the feed",
    description: "Likes a feed item or comment, or removes your like if you already liked it.",
    write: true,
    input: z.object({
      targetType: z
        .enum(FEED_LIKE_TARGET_TYPES)
        .describe("chat or milestone for a feed item; chat_comment or proposal_comment for a comment on one."),
      targetId: idArg("The id of the feed item or comment."),
    }),
    handler: async (args, p) => {
      await requireFeed(p);
      await requireLikeTarget(p, args.targetType, args.targetId);
      return toggleFeedLikeAction(args);
    },
  }),
  defineTool({
    name: "create_place",
    title: "Create a place",
    description: "Creates a new place in the network with you as its owner.",
    write: true,
    input: z.object(placeFields),
    handler: async (args) => createPlaceAction(args),
  }),
  defineTool({
    name: "update_place",
    title: "Update a place",
    description: "Updates a place. Fields you leave out keep their current values.",
    write: true,
    input: z.object(placeFields).partial().extend({ placeId: idArg("Place ID from list_places.") }),
    handler: async (args, p) => {
      const place = await requireNetworkPlace(p, args.placeId);
      const bedroomCount = args.bedroomCount ?? place.bedroomCount;
      const keepNames = bedroomCount === place.bedroomCount ? storedBedroomNames(place.bedroomNames) : undefined;
      return updatePlaceAction({
        placeId: place.id,
        name: args.name ?? place.name,
        address: args.address ?? place.address ?? undefined,
        description: args.description ?? place.description ?? undefined,
        bedroomCount,
        bedroomNames: args.bedroomNames ?? keepNames,
      });
    },
  }),
  defineTool({
    name: "propose_partnership",
    title: "Propose a partnership",
    description: "Sends a sleeping partnership request to someone in the network.",
    write: true,
    input: z.object({ userId: idArg("User ID from list_people.") }),
    handler: async ({ userId }) => proposePartnershipAction(userId),
  }),
  defineTool({
    name: "respond_to_partnership",
    title: "Respond to a partnership request",
    description: "Accepts or declines an incoming sleeping partnership request.",
    write: true,
    input: z.object({
      partnershipId: idArg("Partnership id from list_partnerships."),
      accept: z.boolean().describe("true to accept, false to decline."),
      comment: z.string().max(LONG_TEXT_MAX).optional().describe("Optional reply."),
    }),
    handler: async (args) => respondPartnershipAction(args),
  }),
  defineTool({
    name: "get_preferences",
    title: "View my preferences",
    description: "Shows your current profile and notification preferences.",
    readOnly: true,
    input: noInput,
    handler: async (_args, p) => ({
      profile: await loadProfile(p.userId),
      notifications: await getNotificationPrefsAction(),
    }),
  }),
  defineTool({
    name: "update_profile",
    title: "Update my profile",
    description: "Updates your display name, bio, avatar, theme, or timezone.",
    write: true,
    input: z.object({
      displayName: z.string().trim().min(1).max(LONG_TEXT_MAX).optional().describe("New display name."),
      bio: z.string().max(PROFILE_BIO_MAX_LENGTH).optional().describe("About Me text. Empty clears it."),
      avatarKey: z
        .enum(AVATAR_OPTIONS.map((option) => option.key) as [string, ...string[]])
        .optional()
        .describe("Built-in avatar."),
      theme: z.enum(USER_THEME_IDS).optional().describe("Accent theme."),
      timezone: z.string().max(64).optional().describe("IANA timezone, for example America/Chicago."),
    }),
    handler: async (args, p) => {
      if (args.timezone !== undefined) {
        try {
          new Intl.DateTimeFormat(undefined, { timeZone: args.timezone });
        } catch {
          throw new ToolError("Unknown timezone. Use an IANA name such as America/Chicago.");
        }
      }
      // Validate every field before writing any, so a rejected value saves nothing.
      // Matches the display name rule in updateDisplayNameAction.
      if (args.displayName !== undefined && (args.displayName.trim() === "" || args.displayName.length > LONG_TEXT_MAX)) {
        throw new ToolError("Invalid display name.");
      }
      if (args.bio !== undefined && !profileBioSchema.safeParse(args.bio).success) {
        throw new ToolError(`About Me must be ${PROFILE_BIO_MAX_LENGTH} characters or fewer.`);
      }
      const current = await loadProfile(p.userId);
      const saved: string[] = [];
      const steps: [string, () => Promise<{ ok: boolean; message?: string }>][] = [];
      if (args.displayName !== undefined) {
        steps.push(["displayName", () => updateDisplayNameAction(args.displayName!)]);
      }
      if (args.bio !== undefined) steps.push(["bio", () => updateProfileBioAction(args.bio!)]);
      if (args.avatarKey || args.theme || args.timezone) {
        const form = new FormData();
        form.set("avatarKey", args.avatarKey ?? current.avatarKey ?? AVATAR_OPTIONS[0].key);
        form.set("theme", args.theme ?? current.theme);
        form.set("timezone", args.timezone ?? current.timezone);
        steps.push(["preferences", () => updateProfilePreferencesAction(form)]);
      }
      if (steps.length === 0) throw new ToolError("Provide at least one field to update.");
      for (const [field, run] of steps) {
        const result = await run();
        if (!result.ok) {
          return { ok: false, message: result.message ?? "Update failed.", saved };
        }
        saved.push(field);
      }
      return { ok: true, saved, profile: await loadProfile(p.userId) };
    },
  }),
  defineTool({
    name: "update_notification_preferences",
    title: "Update notification preferences",
    description: "Changes your notification settings. Settings you leave out stay the same.",
    write: true,
    input: z.object({
      globalEnabled: z.boolean().optional().describe("Turn all notifications on or off."),
      email: z.boolean().optional().describe("Email notifications."),
      inApp: z.boolean().optional().describe("In-app notifications."),
      push: z.boolean().optional().describe("Push notifications."),
      quietHoursStart: clock.optional().describe("Quiet hours start as HH:MM, or null to clear."),
      quietHoursEnd: clock.optional().describe("Quiet hours end as HH:MM, or null to clear."),
      sleepingProposals: z.boolean().optional().describe("Alerts for sleeping proposals."),
      eventProposals: z.boolean().optional().describe("Alerts for event proposals."),
      sleepingPartnerProposals: z.boolean().optional().describe("Alerts for partnership requests."),
      reminders: z.boolean().optional().describe("Event reminders."),
      feedChatReplies: z.boolean().optional().describe("Alerts for feed replies."),
    }),
    handler: async (args) => {
      const current = await getNotificationPrefsAction();
      const next = {
        globalEnabled: args.globalEnabled ?? current.globalEnabled,
        channels: {
          ...current.channels,
          email: args.email ?? current.channels.email,
          inApp: args.inApp ?? current.channels.inApp,
          push: args.push ?? current.channels.push,
        },
        quietHoursStart: args.quietHoursStart !== undefined ? args.quietHoursStart : current.quietHoursStart,
        quietHoursEnd: args.quietHoursEnd !== undefined ? args.quietHoursEnd : current.quietHoursEnd,
        alertTypes: {
          sleepingProposals: args.sleepingProposals ?? current.alertTypes.sleepingProposals,
          eventProposals: args.eventProposals ?? current.alertTypes.eventProposals,
          sleepingPartnerProposals: args.sleepingPartnerProposals ?? current.alertTypes.sleepingPartnerProposals,
          reminders: args.reminders ?? current.alertTypes.reminders,
          feedChatReplies: args.feedChatReplies ?? current.alertTypes.feedChatReplies,
        },
      };
      const result = await updateNotificationPrefsAction(next);
      return result.ok ? { ok: true, notifications: next } : result;
    },
  }),
  defineTool({
    name: "retry_calendar_sync",
    title: "Retry a calendar sync",
    description: "Sends a confirmed event to your own connected external calendar again.",
    write: true,
    input: z.object({ proposalId: proposalIdArg }),
    handler: async ({ proposalId }, p) => {
      await requireNetworkProposal(p, proposalId);
      return retryProposalCalendarSyncAction(proposalId, { onlyCaller: true });
    },
  }),
  defineTool({
    name: "send_support_message",
    title: "Send a support message",
    description: "Sends a support message to the PolyCal operators.",
    write: true,
    input: z.object({ message: z.string().trim().min(1).max(LONG_TEXT_MAX).describe("Your message.") }),
    handler: async ({ message }) => submitSupportMessageAction(message),
  }),
];
