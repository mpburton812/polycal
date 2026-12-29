"use server";

import { compare, hash } from "bcryptjs";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, ne, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { auth } from "@/lib/auth";
import { logUserActivity } from "@/lib/audit";
import { logPlatformEvent } from "@/lib/platform-log";
import { requireAdminAccess, requireSession, withDb } from "@/lib/actions/context";
import { isCustomAvatarKey } from "@/lib/constants/avatars";
import { getDb } from "@/lib/db/client";
import { ensureDbReady } from "@/lib/db/ensure-ready";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  calendarConnections,
  locationResidents,
  locations,
  networkMembers,
  proposalInvitees,
  proposalSlotVotes,
  proposals,
  pushSubscriptions,
  sleepingPartnerships,
  storedImages,
  users,
  type UserRole,
} from "@/lib/db/schema";
import {
  getMembership,
  legacyRoleForUser,
  listActiveMemberships,
  removeMembership,
  upsertMembership,
} from "@/lib/networks/membership";
import { isSponsorRole } from "@/lib/networks/roles";
import { resolveAdminAccess } from "@/lib/admin-access";
import { requireNetworkSession } from "@/lib/networks/context";
import { loadNetworkSettings } from "@/lib/networks/settings";
import {
  ACCOUNT_DELETE_CONFIRMATION_PHRASE,
  anonymizedUserFields,
  matchesDeleteConfirmation,
} from "@/lib/users/account-deletion";
import { actorNotifyFields, notifyUser } from "@/lib/notifications";
import {
  dismissAllNotificationsForProposal,
  formatDraftReturnNotification,
} from "@/lib/notifications-draft-return";
import { enterPendingRecoveryIfNeeded } from "@/lib/proposals/pending-recovery";
import { hashLinkToken } from "@/lib/crypto/token-hash";
import {
  deliverLoginCredentials,
  newEmailVerificationToken,
} from "@/lib/email/credentials";
import {
  buildLoginInstructions,
  generateTemporaryPassword,
} from "@/lib/users/credentials";
import { LONG_TEXT_MAX, maxCharsMessage } from "@/lib/validation/string-limits";
import { legacyRoleToNetworkRole, networkRoleToLegacyRole, type NetworkMemberRole } from "@/types/network";

/** Shared username rules for provisioned active accounts. */
const usernameSchema = z
  .string()
  .trim()
  .min(2, "Username must be at least 2 characters.")
  .max(32, "Username must be 32 characters or fewer.")
  .regex(
    /^[a-z0-9._-]+$/i,
    "Username may only contain letters, numbers, and these characters: . _ -",
  );

const optionalNotificationEmailSchema = z
  .union([z.string().trim().email("Enter a valid email address."), z.literal("")])
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const activeUserSchema = z.object({
  username: usernameSchema,
  displayName: z
    .string()
    .trim()
    .min(1, "Display name is required.")
    .max(LONG_TEXT_MAX, maxCharsMessage("Display name", LONG_TEXT_MAX)),
  role: z.enum(["admin", "user"]),
  avatarKey: z.string().optional(),
  notificationEmail: optionalNotificationEmailSchema,
});

const passiveUserSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(1, "Display name is required.")
    .max(LONG_TEXT_MAX, maxCharsMessage("Display name", LONG_TEXT_MAX)),
  avatarKey: z.string().optional(),
});

export interface PersonSummary {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: string;
  avatarKey: string | null;
  /** Optional bio shown under the name on People & Places (PC-117). */
  profileBio: string | null;
}

export interface AdminUserRow {
  id: string;
  displayName: string;
  username: string;
  gender: string | null;
  role: UserRole;
  status: string;
  lastLoginAt: string | null;
  loginCount: number;
  isPlatformAdmin: boolean;
  avatarKey: string | null;
  networkRole: NetworkMemberRole | null;
}

export interface CreateUserResult {
  ok: boolean;
  message: string;
  loginInstructions?: string;
  temporaryPassword?: string;
  userId?: string;
  /** True when Resend accepted the credentials email. */
  emailed?: boolean;
}

export interface UserActionResult {
  ok: boolean;
  message: string;
}

/**
 * Returns whether the session may create users (admin or open provisioning).
 */
async function canProvisionUsers(): Promise<boolean> {
  const session = await auth();
  if (!session?.user) return false;
  if (
    resolveAdminAccess({
      role: session.user.role,
      activeNetworkRole: session.user.activeNetworkRole,
      isPlatformAdmin: session.user.isPlatformAdmin,
    })
  ) {
    return true;
  }

  const networkSession = await requireNetworkSession();
  if (!networkSession.ok) return false;

  await ensureDbReady();
  const settings = await loadNetworkSettings(networkSession.user.activeNetworkId);
  return Boolean(settings?.allowUserProvisioning);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
}

/** Turns Zod issues into a single user-facing sentence. */
function formatZodError(error: z.ZodError): string {
  if (error.issues.length === 0) {
    return "One or more fields are invalid.";
  }

  return error.issues
    .map((issue) => {
      const field = issue.path.at(-1);
      const label =
        field === "username"
          ? "Username"
          : field === "displayName"
            ? "Display name"
            : field === "role"
              ? "Role"
              : field
                ? String(field)
                : "Input";
      return `${label}: ${issue.message}`;
    })
    .join(" ");
}

/**
 * Resolves optional lifecycle-action actor metadata before user rows can be changed (PC-299).
 */
async function lifecycleActorFields(
  db: ReturnType<typeof getDb>,
  actorUserId: string | null,
): Promise<ReturnType<typeof actorNotifyFields> | Record<string, never>> {
  if (!actorUserId) return {};
  const [actor] = await db
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);
  return actorNotifyFields({ id: actorUserId, displayName: actor?.displayName });
}

/**
 * Archives proposals owned by a departing user and removes them as invitees elsewhere (PC-45).
 */
async function archiveProposalsForDeletedUser(
  db: ReturnType<typeof getDb>,
  userId: string,
  actorUserId: string,
): Promise<void> {
  const now = new Date().toISOString();
  const actor = await lifecycleActorFields(db, actorUserId);

  const owned = await db
    .select({ id: proposals.id, title: proposals.title })
    .from(proposals)
    .where(
      and(
        eq(proposals.proposerId, userId),
        inArray(proposals.state, ["draft", "proposed", "resolved"]),
      ),
    );

  for (const proposal of owned) {
    await db
      .update(proposals)
      .set({
        state: "archived",
        scheduledStartAt: null,
        scheduledEndAt: null,
        atRisk: false,
        updatedAt: now,
      })
      .where(eq(proposals.id, proposal.id));

    const invitees = await db
      .select({ userId: proposalInvitees.userId })
      .from(proposalInvitees)
      .where(eq(proposalInvitees.proposalId, proposal.id));

    for (const invitee of invitees) {
      if (invitee.userId === userId) continue;
      await notifyUser(
        invitee.userId,
        "proposal_cancelled",
        `Proposal "${proposal.title}" was archived because the proposer was removed.`,
        { proposalId: proposal.id, ...actor },
      );
    }
  }

  await demoteOrRemoveInviteeFromActiveProposals(db, userId, actorUserId, "removed from the network");
}

/**
 * Removes places created by a departing user (PC-55).
 */
async function deletePlacesOwnedByUser(
  db: ReturnType<typeof getDb>,
  userId: string,
): Promise<void> {
  const ownedPlaces = await db
    .select({ id: locations.id })
    .from(locations)
    .where(eq(locations.createdById, userId));

  for (const place of ownedPlaces) {
    await db.delete(locationResidents).where(eq(locationResidents.locationId, place.id));
    await db
      .update(proposals)
      .set({ locationId: null, updatedAt: new Date().toISOString() })
      .where(eq(proposals.locationId, place.id));
    await db.delete(locations).where(eq(locations.id, place.id));
  }
}

/**
 * Demotes a paused/deleted user to optional on active proposals; reverts when no required remain (PC-45).
 */
async function demoteOrRemoveInviteeFromActiveProposals(
  db: ReturnType<typeof getDb>,
  userId: string,
  actorUserId: string | null,
  reason: string,
): Promise<void> {
  const now = new Date().toISOString();
  const actor = await lifecycleActorFields(db, actorUserId);

  const inviteeRows = await db
    .select({
      id: proposalInvitees.id,
      proposalId: proposalInvitees.proposalId,
      role: proposalInvitees.role,
    })
    .from(proposalInvitees)
    .innerJoin(proposals, eq(proposalInvitees.proposalId, proposals.id))
    .where(
      and(
        eq(proposalInvitees.userId, userId),
        inArray(proposals.state, ["proposed", "resolved"]),
      ),
    );

  for (const row of inviteeRows) {
    await db.delete(proposalSlotVotes).where(
      and(eq(proposalSlotVotes.proposalId, row.proposalId), eq(proposalSlotVotes.userId, userId)),
    );
    await db.delete(proposalInvitees).where(eq(proposalInvitees.id, row.id));

    const [proposal] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.id, row.proposalId))
      .limit(1);
    if (!proposal) continue;

    const remainingRequired = await db
      .select({ userId: proposalInvitees.userId })
      .from(proposalInvitees)
      .where(
        and(eq(proposalInvitees.proposalId, row.proposalId), eq(proposalInvitees.role, "required")),
      );

    if (remainingRequired.length === 0) {
      await enterPendingRecoveryIfNeeded(db, row.proposalId, `participant ${reason}.`);
    } else if (row.role === "required") {
      const notifyIds = new Set<string>([
        proposal.proposerId,
        ...remainingRequired.map((r) => r.userId),
      ]);
      for (const notifyId of notifyIds) {
        await notifyUser(
          notifyId,
          "proposal_attendees_updated",
          `A required attendee was ${reason} on "${proposal.title}".`,
          { proposalId: row.proposalId, ...actor },
        );
      }
    }
  }
}

/**
 * Pauses active proposals involving a user by demoting them to optional (PC-45).
 */
export async function pauseUserProposalSideEffects(
  db: ReturnType<typeof getDb>,
  userId: string,
  actorUserId: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  const actor = await lifecycleActorFields(db, actorUserId);
  const affectedProposalIds = new Set<string>();

  const requiredRows = await db
    .select({ id: proposalInvitees.id, proposalId: proposalInvitees.proposalId })
    .from(proposalInvitees)
    .innerJoin(proposals, eq(proposalInvitees.proposalId, proposals.id))
    .where(
      and(
        eq(proposalInvitees.userId, userId),
        eq(proposalInvitees.role, "required"),
        inArray(proposals.state, ["proposed", "resolved"]),
      ),
    );

  for (const row of requiredRows) {
    await db
      .update(proposalInvitees)
      .set({ role: "optional", voteStatus: "abstain", respondedAt: now })
      .where(eq(proposalInvitees.id, row.id));
    affectedProposalIds.add(row.proposalId);
  }

  for (const proposalId of affectedProposalIds) {
    const remainingRequired = await db
      .select({ userId: proposalInvitees.userId })
      .from(proposalInvitees)
      .where(
        and(eq(proposalInvitees.proposalId, proposalId), eq(proposalInvitees.role, "required")),
      );

    if (remainingRequired.length > 0) continue;

    const [proposal] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.id, proposalId))
      .limit(1);
    if (!proposal) continue;

    const noteLine = "Returned to drafts: no required invitees remain after a participant was paused.";
    await db
      .update(proposals)
      .set({
        state: "draft",
        atRisk: false,
        notes: proposal.notes?.trim() ? `${proposal.notes.trim()}\n${noteLine}` : noteLine,
        updatedAt: now,
      })
      .where(eq(proposals.id, proposalId));

    const invitees = await db
      .select({ userId: proposalInvitees.userId })
      .from(proposalInvitees)
      .where(eq(proposalInvitees.proposalId, proposalId));

    const notifyIds = new Set<string>([proposal.proposerId, ...invitees.map((i) => i.userId)]);
    await dismissAllNotificationsForProposal(proposalId);
    const message = formatDraftReturnNotification(
      proposal.title,
      "no required invitees remain after a participant was paused",
    );
    for (const notifyId of notifyIds) {
      await notifyUser(notifyId, "proposal_reverted_to_draft", message, {
        proposalId,
        reason: "participant paused",
        ...actor,
      });
    }
  }
}

/**
 * Lists active and passive users for the People tab (PC-35/36).
 * Scoped to the caller's active network membership (PC-357).
 */
export async function listPeopleAction(): Promise<PersonSummary[]> {
  await ensureDbReady();
  const networkSession = await requireNetworkSession();
  if (!networkSession.ok) {
    return [];
  }
  const db = getDb();
  const memberRows = await db
    .select({ userId: networkMembers.userId, role: networkMembers.role })
    .from(networkMembers)
    .where(
      and(
        eq(networkMembers.networkId, networkSession.user.activeNetworkId),
        eq(networkMembers.status, "active"),
      ),
    );
  const memberIds = memberRows.map((r) => r.userId);
  if (memberIds.length === 0) return [];
  const roleByUser = new Map(
    memberRows.map((row) => [row.userId, networkRoleToLegacyRole(row.role as NetworkMemberRole)]),
  );

  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      status: users.status,
      avatarKey: users.avatarKey,
      profileBio: users.profileBio,
    })
    .from(users)
    .where(and(eq(users.status, "active"), inArray(users.id, memberIds)))
    .orderBy(asc(users.displayName));

  return rows.map((row) => ({
    ...row,
    role: roleByUser.get(row.id) ?? "user",
    avatarKey: row.avatarKey ?? null,
    profileBio: row.profileBio?.trim() || null,
  }));
}

/**
 * Creates an active user with a temporary password and clipboard instructions (PC-35 / PC-155).
 * Non-admin provisioners may only create User-role accounts.
 */
export async function createActiveUserAction(
  input: z.infer<typeof activeUserSchema>,
): Promise<CreateUserResult> {
  if (!(await canProvisionUsers())) {
    return { ok: false, message: "You do not have permission to create users." };
  }

  const session = await auth();
  const parsed = activeUserSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  const callerIsAdmin = session?.user?.role === "admin";
  const role = callerIsAdmin ? parsed.data.role : "user";
  if (!callerIsAdmin && parsed.data.role === "admin") {
    return {
      ok: false,
      message: "Only administrators can create admin accounts.",
    };
  }

  await ensureDbReady();
  const db = getDb();
  const username = parsed.data.username.toLowerCase();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  if (existing) {
    return { ok: false, message: "Username is already taken." };
  }

  const tempPassword = generateTemporaryPassword();
  const passwordHash = await hash(tempPassword, 12);
  const now = new Date().toISOString();
  const userId = `user-${randomUUID()}`;
  const notificationEmail = parsed.data.notificationEmail?.trim() || null;
  const verifyToken = notificationEmail ? newEmailVerificationToken() : null;
  const verifyExpires = notificationEmail
    ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    : null;

  await db.insert(users).values({
    id: userId,
    username,
    displayName: parsed.data.displayName,
    passwordHash,
    role,
    status: "active",
    mustChangePassword: true,
    avatarKey: parsed.data.avatarKey ?? "bird_blue",
    theme: "sage",
    loginCount: 0,
    onboardingComplete: false,
    notificationEmail,
    emailVerifiedAt: null,
    // Digest at rest; `verifyToken` (raw) is handed to the email sender below.
    emailVerificationToken: verifyToken ? hashLinkToken(verifyToken) : null,
    emailVerificationTokenExpiresAt: verifyExpires,
    createdAt: now,
    updatedAt: now,
  });

  const networkSession = await requireNetworkSession();
  if (networkSession.ok) {
    await upsertMembership({
      networkId: networkSession.user.activeNetworkId,
      userId,
      role: role === "admin" ? "network_admin" : "user",
    });
  }

  await logUserActivity(
    session?.user?.id ?? null,
    "users.create_active",
    JSON.stringify({ userId, username, role, emailedTo: Boolean(notificationEmail) }),
  );
  if (networkSession.ok) {
    await logPlatformEvent({
      actorUserId: session?.user?.id ?? null,
      networkId: networkSession.user.activeNetworkId,
      action: "users.create_active",
      summary: `A user was added to ${networkSession.user.networkName}`,
      severity: "major",
      targetUserId: userId,
      targetDisplayName: parsed.data.displayName,
    });
  }

  const delivery = await deliverLoginCredentials({
    actorUserId: session?.user?.id ?? null,
    targetUserId: userId,
    username,
    password: tempPassword,
    toEmail: notificationEmail,
    includeVerifyLink: Boolean(verifyToken),
    verifyToken,
  });

  revalidatePath("/people-places");
  revalidatePath("/admin");
  revalidatePath("/api/dev/users");

  return {
    ok: true,
    message: delivery.emailed
      ? `Created active user ${parsed.data.displayName}. Login emailed.`
      : `Created active user ${parsed.data.displayName}.`,
    userId,
    temporaryPassword: tempPassword,
    loginInstructions: delivery.loginInstructions,
    emailed: delivery.emailed,
  };
}

const updateProvisionedUsernameSchema = z.object({
  userId: z.string().min(1, "User id is required."),
  username: usernameSchema,
  temporaryPassword: z.string().min(8, "Temporary password is missing or too short."),
});

/**
 * Checks whether a username is available (PC-35).
 */
export async function checkUsernameAvailableAction(
  username: string,
  excludeUserId?: string,
): Promise<{ available: boolean; message: string }> {
  const parsed = usernameSchema.safeParse(username);
  if (!parsed.success) {
    return {
      available: false,
      message: formatZodError(parsed.error),
    };
  }

  const normalized = parsed.data.toLowerCase();
  if (!checkRateLimit(`username-check:${normalized}`, 30, 60_000)) {
    return { available: false, message: "Too many checks. Try again shortly." };
  }

  await ensureDbReady();
  const db = getDb();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, normalized))
    .limit(1);

  if (existing && existing.id !== excludeUserId) {
    return { available: false, message: "Username is already in use." };
  }

  return { available: true, message: "Username is available." };
}

/**
 * Updates username for a freshly provisioned user and returns refreshed credentials (PC-35).
 */
export async function updateProvisionedUsernameAction(
  input: z.infer<typeof updateProvisionedUsernameSchema>,
): Promise<CreateUserResult> {
  if (!(await canProvisionUsers())) {
    return { ok: false, message: "You do not have permission to update users." };
  }

  const parsed = updateProvisionedUsernameSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  await ensureDbReady();
  const db = getDb();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, parsed.data.userId))
    .limit(1);

  if (!user || user.role === "passive" || !user.mustChangePassword) {
    return { ok: false, message: "Only newly provisioned active users can be updated here." };
  }

  const username = parsed.data.username.toLowerCase();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  if (existing && existing.id !== user.id) {
    return { ok: false, message: "Username is already in use." };
  }

  const now = new Date().toISOString();
  await db
    .update(users)
    .set({ username, updatedAt: now })
    .where(eq(users.id, user.id));

  revalidatePath("/people-places");
  revalidatePath("/admin");
  revalidatePath("/api/dev/users");

  return {
    ok: true,
    message: "Username updated.",
    userId: user.id,
    temporaryPassword: parsed.data.temporaryPassword,
    loginInstructions: buildLoginInstructions({
      username,
      password: parsed.data.temporaryPassword,
    }),
  };
}

/**
 * Creates a passive schedulable profile without login credentials (PC-35/36).
 */
export async function createPassiveUserAction(
  input: z.infer<typeof passiveUserSchema>,
): Promise<CreateUserResult> {
  if (!(await canProvisionUsers())) {
    return { ok: false, message: "You do not have permission to create users." };
  }

  const sessionResult = await requireSession();
  if (!sessionResult.ok) {
    return { ok: false, message: sessionResult.message };
  }

  const parsed = passiveUserSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  return withDb(async (db) => {
  const now = new Date().toISOString();
  const userId = `passive-${randomUUID()}`;
  const username = `passive-${slugify(parsed.data.displayName)}-${userId.slice(-6)}`;
  const passwordHash = await hash(randomUUID(), 12);

  await db.insert(users).values({
    id: userId,
    username,
    displayName: parsed.data.displayName,
    passwordHash,
    role: "passive",
    status: "active",
    mustChangePassword: false,
    avatarKey: parsed.data.avatarKey ?? "bird_green",
    theme: "sage",
    loginCount: 0,
    ownedByUserId: sessionResult.user.id,
    createdAt: now,
    updatedAt: now,
  });

  const networkSession = await requireNetworkSession();
  if (networkSession.ok) {
    await upsertMembership({
      networkId: networkSession.user.activeNetworkId,
      userId,
      role: "passive",
    });
  }

  await logUserActivity(
    sessionResult.user.id,
    "users.create_passive",
    JSON.stringify({ userId, displayName: parsed.data.displayName }),
  );

  revalidatePath("/people-places");
  revalidatePath("/admin");

  return {
    ok: true,
    message: `Created proxy profile ${parsed.data.displayName}.`,
    userId,
  };
  });
}

const adminUpdateUserSchema = z.object({
  userId: z.string().min(1, "User id is required."),
  displayName: z
    .string()
    .trim()
    .min(1, "Display name is required.")
    .max(LONG_TEXT_MAX, maxCharsMessage("Display name", LONG_TEXT_MAX)),
  avatarKey: z.string().optional(),
  role: z.enum(["admin", "user"]).optional(),
  username: usernameSchema.optional(),
  gender: z.string().trim().max(40).optional().nullable(),
});

/**
 * Updates any network member (admin only, PC-35).
 */
export async function updateUserAction(
  input: z.infer<typeof adminUpdateUserSchema>,
): Promise<UserActionResult> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) {
    return { ok: false, message: adminResult.message };
  }

  const parsed = adminUpdateUserSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  await ensureDbReady();
  const db = getDb();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, parsed.data.userId))
    .limit(1);

  if (!user || user.status !== "active") {
    return { ok: false, message: "User not found." };
  }

  const now = new Date().toISOString();
  const updates: {
    displayName: string;
    avatarKey?: string;
    role?: "admin" | "user";
    username?: string;
    gender?: string | null;
    updatedAt: string;
  } = {
    displayName: parsed.data.displayName,
    updatedAt: now,
  };

  if (parsed.data.avatarKey) {
    updates.avatarKey = parsed.data.avatarKey;
  }

  if (parsed.data.gender !== undefined) {
    updates.gender = parsed.data.gender?.trim() || null;
  }

  if (user.role !== "passive") {
    if (parsed.data.role) {
      const networkSession = await requireNetworkSession();
      if (networkSession.ok) {
        const membership = await getMembership(user.id, networkSession.user.activeNetworkId);
        if (isSponsorRole(membership?.role) && parsed.data.role !== "admin") {
          return { ok: false, message: "The Sponsor cannot be demoted." };
        }
      }
      updates.role = parsed.data.role;
    }
    if (parsed.data.username) {
      const username = parsed.data.username.toLowerCase();
      const availability = await checkUsernameAvailableAction(username, user.id);
      if (!availability.available) {
        return { ok: false, message: availability.message };
      }
      updates.username = username;
    }
  }

  await db.update(users).set(updates).where(eq(users.id, user.id));

  await logUserActivity(
    adminResult.user.id,
    "users.admin_update",
    JSON.stringify({ userId: user.id, updates }),
  );
  if (parsed.data.role && parsed.data.role !== user.role) {
    await logPlatformEvent({
      actorUserId: adminResult.user.id,
      action: "users.admin_update",
      summary: `Access level changed for ${parsed.data.displayName}`,
      severity: "major",
      targetUserId: user.id,
      targetDisplayName: parsed.data.displayName,
    });
  }

  revalidatePath("/people-places");
  revalidatePath("/admin");
  revalidatePath("/api/dev/users");
  revalidatePath("/profile");

  return { ok: true, message: `Updated ${parsed.data.displayName}.` };
}

/**
 * Tears down a departing member's graph edges and erases their personal data (PC-354).
 *
 * Shared by the admin delete tool and self-service deletion so both routes purge exactly
 * the same surface. The `users` row survives as an anonymized tombstone because proposals,
 * feed posts, and activity logs hold foreign keys to it — see `anonymizedUserFields` for
 * the column-level contract.
 */
async function eraseAccount(
  db: ReturnType<typeof getDb>,
  user: typeof users.$inferSelect,
  actorUserId: string,
): Promise<void> {
  const userId = user.id;

  await db
    .delete(sleepingPartnerships)
    .where(
      or(
        eq(sleepingPartnerships.userLowId, userId),
        eq(sleepingPartnerships.userHighId, userId),
        eq(sleepingPartnerships.proposedById, userId),
      ),
    );

  await db
    .delete(locationResidents)
    .where(
      or(
        eq(locationResidents.userId, userId),
        eq(locationResidents.proposedById, userId),
      ),
    );

  await deletePlacesOwnedByUser(db, userId);

  await archiveProposalsForDeletedUser(db, userId, actorUserId);
  await demoteOrRemoveInviteeFromActiveProposals(db, userId, actorUserId, "removed");

  const { purgeUserGoogleCalendarData } = await import("@/lib/calendar/purge-google");
  await purgeUserGoogleCalendarData(db, userId);
  await db.delete(calendarConnections).where(eq(calendarConnections.userId, userId));

  // Push endpoints are device credentials: leaving them would keep delivering notifications
  // to a browser whose account no longer exists.
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));

  const { purgeMcpConnections } = await import("@/lib/mcp/cleanup");
  await purgeMcpConnections(db, { userId });

  if (isCustomAvatarKey(user.avatarKey)) {
    const imageId = user.avatarKey!.slice("custom:".length);
    await db.delete(storedImages).where(eq(storedImages.id, imageId));
  }

  await db
    .update(users)
    .set(
      anonymizedUserFields({
        userId,
        sessionVersion: user.sessionVersion,
        // Random secret nobody holds — the column is NOT NULL and must stay unusable.
        passwordHash: await hash(randomUUID(), 12),
        now: new Date().toISOString(),
      }),
    )
    .where(eq(users.id, userId));
}

/** Revalidates every surface that renders member names or their proposals. */
function revalidateAfterAccountRemoval(): void {
  revalidatePath("/people-places");
  revalidatePath("/admin");
  revalidatePath("/api/dev/users");
  revalidatePath("/proposals");
  revalidatePath("/schedule");
}

/**
 * Soft-deletes a user from the active network (admin only, PC-35 / PC-354 / PC-357).
 *
 * Removes membership first. When the user has no remaining active memberships,
 * erases personal graph edges and anonymizes the account (same as legacy delete).
 * Users who remain in other networks are only removed from this one — use
 * `banUserFromAllNetworksAction` for a platform-wide ban (PC-362).
 */
export async function deleteUserAction(userId: string): Promise<UserActionResult> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) {
    return { ok: false, message: adminResult.message };
  }

  if (userId === adminResult.user.id) {
    return { ok: false, message: "You cannot delete your own account." };
  }

  await ensureDbReady();
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || (user.status !== "active" && user.status !== "paused")) {
    return { ok: false, message: "User not found." };
  }

  const networkSession = await requireNetworkSession();
  if (networkSession.ok) {
    const membership = await getMembership(userId, networkSession.user.activeNetworkId);
    if (isSponsorRole(membership?.role)) {
      return { ok: false, message: "The Sponsor cannot be removed." };
    }
    await removeMembership(userId, networkSession.user.activeNetworkId);
  }

  const remaining = await listActiveMemberships(userId);
  if (remaining.length > 0) {
    await logUserActivity(
      adminResult.user.id,
      "users.network_remove",
      JSON.stringify({
        userId,
        username: user.username,
        networkId: networkSession.ok ? networkSession.user.activeNetworkId : null,
      }),
    );
    await logPlatformEvent({
      actorUserId: adminResult.user.id,
      networkId: networkSession.ok ? networkSession.user.activeNetworkId : null,
      action: "users.network_remove",
      summary: `${user.displayName} was removed from ${networkSession.ok ? networkSession.user.networkName : "a network"}`,
      severity: "major",
      targetUserId: userId,
      targetDisplayName: user.displayName,
    });
    revalidateAfterAccountRemoval();
    return {
      ok: true,
      message: `Removed ${user.displayName} from this network.`,
    };
  }

  await eraseAccount(db, user, adminResult.user.id);

  await logUserActivity(
    adminResult.user.id,
    "users.admin_delete",
    JSON.stringify({ userId, username: user.username }),
  );

  revalidateAfterAccountRemoval();

  return { ok: true, message: `Deleted ${user.displayName}.` };
}

const deleteMyAccountSchema = z.object({
  password: z.string().min(1, "Enter your password to confirm."),
  confirmation: z.string().min(1, "Type the confirmation phrase."),
});

/**
 * Erases the signed-in member's own account (PC-354).
 *
 * Two independent confirmations are required — the current password (proves the person at
 * the keyboard owns the session) and a typed phrase (proves the destruction is intended) —
 * because the operation is irreversible and reachable from a normal settings screen.
 * Callers must sign out afterwards; the bumped `sessionVersion` also invalidates the JWT.
 */
export async function deleteMyAccountAction(
  input: z.infer<typeof deleteMyAccountSchema>,
): Promise<UserActionResult> {
  const sessionResult = await requireSession();
  if (!sessionResult.ok) {
    return { ok: false, message: sessionResult.message };
  }

  // An impersonating admin holds the target's session but not their password or consent.
  if (sessionResult.user.isImpersonating) {
    return { ok: false, message: "Account deletion is unavailable while impersonating." };
  }

  const parsed = deleteMyAccountSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  if (!matchesDeleteConfirmation(parsed.data.confirmation)) {
    return {
      ok: false,
      message: `Type "${ACCOUNT_DELETE_CONFIRMATION_PHRASE}" to confirm.`,
    };
  }

  if (!checkRateLimit(`account-delete:${sessionResult.user.id}`, 5, 60_000)) {
    return { ok: false, message: "Too many attempts. Try again in a minute." };
  }

  await ensureDbReady();
  const db = getDb();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, sessionResult.user.id))
    .limit(1);
  if (!user || user.status === "deleted") {
    return { ok: false, message: "Account not found." };
  }

  const passwordValid = await compare(parsed.data.password, user.passwordHash);
  if (!passwordValid) {
    await logUserActivity(user.id, "users.self_delete_bad_password");
    return { ok: false, message: "Password is incorrect." };
  }

  const legacyRole = await legacyRoleForUser(user.id);
  if (legacyRole === "admin") {
    const remainingAdmins = await db
      .select({ id: networkMembers.userId })
      .from(networkMembers)
      .innerJoin(users, eq(users.id, networkMembers.userId))
      .where(
        and(
          inArray(networkMembers.role, ["sponsor", "network_admin"]),
          eq(networkMembers.status, "active"),
          eq(users.status, "active"),
          ne(networkMembers.userId, user.id),
        ),
      );
    if (remainingAdmins.length === 0) {
      return {
        ok: false,
        message:
          "You are the only active administrator. Promote another admin before deleting your account.",
      };
    }
  }

  await eraseAccount(db, user, user.id);

  await logUserActivity(
    user.id,
    "users.self_delete",
    JSON.stringify({ userId: user.id, username: user.username }),
  );

  revalidateAfterAccountRemoval();

  return { ok: true, message: "Your account has been deleted." };
}

/**
 * Lists users for Admin → User management (PC-31 / PC-157 / PC-496).
 * Scoped to active members of the admin's active network so a soft network
 * remove drops the row instead of leaving a global non-deleted user visible.
 */
export async function listAdminUsersAction(): Promise<AdminUserRow[]> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) return [];

  await ensureDbReady();
  const db = getDb();
  const networkSession = await requireNetworkSession();
  if (!networkSession.ok) return [];

  const rows = await db
    .select({
      id: users.id,
      displayName: users.displayName,
      username: users.username,
      gender: users.gender,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      loginCount: users.loginCount,
      isPlatformAdmin: users.isPlatformAdmin,
      avatarKey: users.avatarKey,
      networkRole: networkMembers.role,
    })
    .from(users)
    .innerJoin(networkMembers, eq(networkMembers.userId, users.id))
    .where(
      and(
        eq(networkMembers.networkId, networkSession.user.activeNetworkId),
        eq(networkMembers.status, "active"),
        ne(users.status, "deleted"),
      ),
    )
    .orderBy(asc(users.displayName));

  return rows.map((row) => ({
    id: row.id,
    displayName: row.displayName,
    username: row.username,
    gender: row.gender,
    role: networkRoleToLegacyRole(row.networkRole as NetworkMemberRole),
    status: row.status,
    lastLoginAt: row.lastLoginAt,
    loginCount: row.loginCount,
    avatarKey: row.avatarKey,
    isPlatformAdmin: row.isPlatformAdmin === true,
    networkRole: (row.networkRole as NetworkMemberRole) ?? null,
  }));
}

/**
 * Pauses a user account and invalidates active sessions (PC-31).
 */
export async function pauseUserAction(
  userId: string,
  options?: { reason?: string; durationDays?: number },
): Promise<UserActionResult> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) return { ok: false, message: adminResult.message };
  if (userId === adminResult.user.id) {
    return { ok: false, message: "You cannot pause your own account." };
  }

  const reason = options?.reason?.trim();
  if (!reason) {
    return { ok: false, message: "A reason is required to pause a user." };
  }

  await ensureDbReady();
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.status !== "active") {
    return { ok: false, message: "User not found or not active." };
  }

  await pauseUserProposalSideEffects(db, userId, adminResult.user.id);

  const now = new Date().toISOString();
  const { moderationExpiresFromDays } = await import("@/lib/users/moderation");
  await db
    .update(users)
    .set({
      status: "paused",
      moderationReason: reason,
      moderationExpiresAt: moderationExpiresFromDays(options?.durationDays),
      sessionVersion: user.sessionVersion + 1,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  await logUserActivity(
    adminResult.user.id,
    "users.admin_pause",
    JSON.stringify({ userId, reason }),
  );
  await logPlatformEvent({
    actorUserId: adminResult.user.id,
    action: "users.admin_pause",
    summary: `User paused: ${user.displayName}`,
    severity: "major",
    targetUserId: userId,
    targetDisplayName: user.displayName,
  });
  revalidatePath("/admin");
  revalidatePath("/people-places");
  revalidatePath("/proposals");
  revalidatePath("/schedule");
  return { ok: true, message: `Paused ${user.displayName}.` };
}

/**
 * Resumes a paused user account (PC-31).
 */
export async function resumeUserAction(userId: string): Promise<UserActionResult> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) return { ok: false, message: adminResult.message };

  await ensureDbReady();
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.status !== "paused") {
    return { ok: false, message: "User is not paused." };
  }

  const now = new Date().toISOString();
  await db
    .update(users)
    .set({ status: "active", moderationReason: null, moderationExpiresAt: null, updatedAt: now })
    .where(eq(users.id, userId));

  await logUserActivity(adminResult.user.id, "users.admin_resume", JSON.stringify({ userId }));
  await logPlatformEvent({
    actorUserId: adminResult.user.id,
    action: "users.admin_resume",
    summary: `User resumed: ${user.displayName}`,
    severity: "major",
    targetUserId: userId,
    targetDisplayName: user.displayName,
  });
  revalidatePath("/admin");
  revalidatePath("/people-places");
  return { ok: true, message: `Resumed ${user.displayName}.` };
}

const adminResetPasswordSchema = z.object({
  userId: z.string().min(1),
});

/**
 * Resets an active user's password and returns clipboard instructions (PC-10).
 */
export async function adminResetPasswordAction(
  input: z.infer<typeof adminResetPasswordSchema>,
): Promise<CreateUserResult> {
  const adminResult = await requireAdminAccess();
  if (!adminResult.ok) return { ok: false, message: adminResult.message };

  const parsed = adminResetPasswordSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Invalid input." };

  await ensureDbReady();
  const db = getDb();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, parsed.data.userId))
    .limit(1);

  if (!user || user.role === "passive" || user.status !== "active") {
    return { ok: false, message: "Active user not found." };
  }

  const tempPassword = generateTemporaryPassword();
  const passwordHash = await hash(tempPassword, 12);
  const now = new Date().toISOString();

  await db
    .update(users)
    .set({
      passwordHash,
      mustChangePassword: true,
      sessionVersion: user.sessionVersion + 1,
      updatedAt: now,
    })
    .where(eq(users.id, user.id));

  await logUserActivity(
    adminResult.user.id,
    "users.admin_reset_password",
    JSON.stringify({ userId: user.id }),
  );
  await logPlatformEvent({
    actorUserId: adminResult.user.id,
    action: "users.admin_reset_password",
    summary: `Admin reset password for ${user.displayName}`,
    severity: "major",
    targetUserId: user.id,
    targetDisplayName: user.displayName,
  });

  const canEmail = Boolean(user.notificationEmail && user.emailVerifiedAt);
  const delivery = await deliverLoginCredentials({
    actorUserId: adminResult.user.id,
    targetUserId: user.id,
    username: user.username,
    password: tempPassword,
    toEmail: canEmail ? user.notificationEmail : null,
  });

  revalidatePath("/admin");
  revalidatePath("/people-places");

  return {
    ok: true,
    message: delivery.emailed
      ? `Password reset for ${user.displayName}. Instructions emailed.`
      : `Password reset for ${user.displayName}. Copy instructions to share securely.`,
    userId: user.id,
    temporaryPassword: tempPassword,
    loginInstructions: delivery.loginInstructions,
    emailed: delivery.emailed,
  };
}

const activatePassiveSchema = z.object({
  userId: z.string().min(1),
  username: usernameSchema,
  role: z.enum(["admin", "user"]).default("user"),
  notificationEmail: optionalNotificationEmailSchema,
});

/**
 * Converts a passive profile into an active user with login credentials (PC-10 / PC-155 / PC-161).
 * Non-admin provisioners may only activate as User role.
 */
export async function activatePassiveUserAction(
  input: z.infer<typeof activatePassiveSchema>,
): Promise<CreateUserResult> {
  if (!(await canProvisionUsers())) {
    return { ok: false, message: "You do not have permission to activate users." };
  }

  const sessionResult = await requireSession();
  if (!sessionResult.ok) {
    return { ok: false, message: sessionResult.message };
  }

  const parsed = activatePassiveSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: formatZodError(parsed.error) };
  }

  const callerIsAdmin = sessionResult.user.role === "admin";
  const role = callerIsAdmin ? parsed.data.role : "user";
  if (!callerIsAdmin && parsed.data.role === "admin") {
    return {
      ok: false,
      message: "Only administrators can activate users as admins.",
    };
  }

  return withDb(async (db) => {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, parsed.data.userId))
    .limit(1);

  if (!user || user.role !== "passive" || user.status !== "active") {
    return { ok: false, message: "Proxy profile not found." };
  }

  const username = parsed.data.username.toLowerCase();
  const availability = await checkUsernameAvailableAction(username);
  if (!availability.available) {
    return { ok: false, message: availability.message };
  }

  const tempPassword = generateTemporaryPassword();
  const passwordHash = await hash(tempPassword, 12);
  const now = new Date().toISOString();
  const notificationEmail =
    parsed.data.notificationEmail?.trim() || user.notificationEmail || null;
  const verifyToken = notificationEmail ? newEmailVerificationToken() : null;
  const verifyExpires = notificationEmail
    ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    : null;

  await db
    .update(users)
    .set({
      username,
      passwordHash,
      role,
      mustChangePassword: true,
      onboardingComplete: false,
      activatedFromPassiveAt: now,
      notificationEmail,
      emailVerifiedAt: null,
      // Digest at rest; `verifyToken` (raw) is handed to the email sender below.
      emailVerificationToken: verifyToken ? hashLinkToken(verifyToken) : null,
      emailVerificationTokenExpiresAt: verifyExpires,
      updatedAt: now,
    })
    .where(eq(users.id, user.id));

  const networkSession = await requireNetworkSession();
  if (networkSession.ok) {
    await upsertMembership({
      networkId: networkSession.user.activeNetworkId,
      userId: user.id,
      role: legacyRoleToNetworkRole(role),
    });
  }

  await logUserActivity(
    sessionResult.user.id,
    "users.activate_passive",
    JSON.stringify({ userId: user.id, username, emailedTo: Boolean(notificationEmail) }),
  );

  const delivery = await deliverLoginCredentials({
    actorUserId: sessionResult.user.id,
    targetUserId: user.id,
    username,
    password: tempPassword,
    toEmail: notificationEmail,
    includeVerifyLink: Boolean(verifyToken),
    verifyToken,
  });

  revalidatePath("/people-places");
  revalidatePath("/admin");
  revalidatePath("/api/dev/users");

  return {
    ok: true,
    message: delivery.emailed
      ? `Activated ${user.displayName} as an active user. Login emailed.`
      : `Activated ${user.displayName} as an active user.`,
    userId: user.id,
    temporaryPassword: tempPassword,
    loginInstructions: delivery.loginInstructions,
    emailed: delivery.emailed,
  };
  });
}

export async function getProvisioningPolicyAction(): Promise<{
  canProvision: boolean;
  isAdmin: boolean;
}> {
  const session = await auth();
  const isAdmin = session?.user?.role === "admin";
  return {
    canProvision: await canProvisionUsers(),
    isAdmin: Boolean(isAdmin),
  };
}
