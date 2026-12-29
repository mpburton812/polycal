import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { locations, networkMembers, proposals } from "@/lib/db/schema";
import type { McpPrincipal } from "@/lib/mcp/oauth";
import { ToolError } from "@/lib/mcp/tool";
import { sleepingDateToStartIso } from "@/lib/proposals/sleeping-schedule";
import { endOfCivilDayInZone, localDateKey, zonedWallTimeToUtc } from "@/lib/schedule/dates";

/**
 * Loads a proposal only when it belongs to the connected network. Several
 * server actions look proposals up by ID alone, so this check runs first.
 */
export async function requireNetworkProposal(principal: McpPrincipal, proposalId: string) {
  const [row] = await getDb().select().from(proposals).where(eq(proposals.id, proposalId)).limit(1);
  if (!row || row.networkId !== principal.networkId) throw new ToolError("Proposal not found.");
  return row;
}

/** Loads a place only when it belongs to the connected network. */
export async function requireNetworkPlace(principal: McpPrincipal, placeId: string) {
  const [row] = await getDb().select().from(locations).where(eq(locations.id, placeId)).limit(1);
  if (!row || row.networkId !== principal.networkId) throw new ToolError("Place not found.");
  return row;
}

/** Rejects user IDs that are not active members of the connected network. */
export async function requireNetworkMembers(principal: McpPrincipal, userIds: string[]): Promise<void> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return;
  const rows = await getDb()
    .select({ userId: networkMembers.userId })
    .from(networkMembers)
    .where(
      and(
        eq(networkMembers.networkId, principal.networkId),
        eq(networkMembers.status, "active"),
        inArray(networkMembers.userId, unique),
      ),
    );
  if (rows.length !== unique.length) {
    throw new ToolError("One or more people are not members of this network. Use list_people for IDs.");
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const ZONED_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** True for a real yyyy-MM-dd calendar date. */
export function isCivilDate(value: string): boolean {
  if (!DATE_ONLY.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/**
 * Converts a client-supplied time to a UTC ISO string. Values without an
 * offset are read in the user's account timezone; bare dates map to the start
 * or end of that day.
 */
export function toInstant(value: string, timezone: string, bound: "start" | "end" = "start"): string {
  const input = value.trim();
  if (isCivilDate(input)) {
    if (bound === "end") return endOfCivilDayInZone(input, timezone).toISOString();
    return sleepingDateToStartIso(input, timezone)!;
  }
  const local = LOCAL_DATE_TIME.exec(input);
  if (local && isCivilDate(local[1]!)) {
    const [hour, minute, second] = [Number(local[2]), Number(local[3]), Number(local[4] ?? 0)];
    if (hour < 24 && minute < 60 && second < 60) {
      return zonedWallTimeToUtc(local[1]!, hour, minute, second, 0, timezone).toISOString();
    }
  }
  if (ZONED_DATE_TIME.test(input) && isCivilDate(input.slice(0, 10))) {
    const ms = Date.parse(input);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  throw new ToolError(`Invalid date or time "${input}". Use YYYY-MM-DD or an ISO 8601 date-time.`);
}

/** Extracts the civil date a client-supplied value falls on. */
export function toCivilDate(value: string, timezone: string): string {
  const input = value.trim();
  if (isCivilDate(input)) return input;
  return localDateKey(toInstant(input, timezone), timezone);
}

/** Ensures an end instant is not before its start. */
export function assertOrdered(start: string, end: string | undefined): void {
  if (end && Date.parse(end) < Date.parse(start)) {
    throw new ToolError("The end time must be after the start time.");
  }
}

export const TIME_HINT =
  "ISO 8601 date-time (for example 2027-01-15T19:00:00-05:00) or YYYY-MM-DD. Times without an offset use your PolyCal timezone.";
