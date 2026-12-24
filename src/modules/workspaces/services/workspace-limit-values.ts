import { MAX_ATTACHMENTS_MAX_TOTAL_MB } from "../../../config/smtp.ts";
import {
  WORKSPACE_LIMIT_NAMES,
  type WorkspaceLimitChanges,
  type WorkspaceLimitName,
  type WorkspaceLimits,
  type WorkspaceLimitsForm,
} from "../types/workspace-limits.types.ts";

/**
 * The values of the workspace limits (#559): reading the form, and telling
 * what changed. Pure.
 */

/** The highest value of a count: far above any real use, and safe in an `integer`. */
export const MAX_WORKSPACE_LIMIT = 1_000_000_000;

/** The highest value of each limit. The lowest is always 1. */
export function maxOfLimit(name: WorkspaceLimitName): number {
  return name === "limitAttachmentMb"
    ? MAX_ATTACHMENTS_MAX_TOTAL_MB
    : MAX_WORKSPACE_LIMIT;
}

/**
 * One field: a whole number from 1 to `max`, empty for no limit, anything
 * else `undefined`. 0 is refused: elsewhere in BunMail 0 means "no limit",
 * and suspending is the way to stop a workspace.
 */
function parseLimit(raw: string, max: number): number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  if (!/^\d{1,10}$/.test(text)) return undefined;
  const value = Number(text);
  return value >= 1 && value <= max ? value : undefined;
}

/** The limits of a submitted form, or `null` when any field is not valid. */
export function parseWorkspaceLimits(form: WorkspaceLimitsForm): WorkspaceLimits | null {
  const limits: WorkspaceLimits = {
    limitDailyRecipients: null,
    limitMonthlyRecipients: null,
    limitDomains: null,
    limitApiKeys: null,
    limitMembers: null,
    limitAttachmentMb: null,
  };
  for (const name of WORKSPACE_LIMIT_NAMES) {
    const value = parseLimit(form[name], maxOfLimit(name));
    if (value === undefined) return null;
    limits[name] = value;
  }
  return limits;
}

/** The limits that differ, or `null` when none does. */
export function changedLimits(
  from: WorkspaceLimits,
  to: WorkspaceLimits,
): WorkspaceLimitChanges | null {
  const changes: WorkspaceLimitChanges = {};
  for (const name of WORKSPACE_LIMIT_NAMES) {
    if (from[name] !== to[name]) changes[name] = { from: from[name], to: to[name] };
  }
  return Object.keys(changes).length > 0 ? changes : null;
}
