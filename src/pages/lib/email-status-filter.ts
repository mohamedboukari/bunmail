import {
  isEmailStatus,
  type ListEmailsFilters,
} from "../../modules/emails/types/email.types.ts";

/** The Emails page's own tab beside the email statuses (#539). */
export const SCHEDULED_TAB = "scheduled";

/**
 * The filters of the Emails page's `status` query value, shared by the list
 * and its CSV export. Scheduled emails that wait are `queued` in the
 * database; on the dashboard they have their own tab and leave the Queued
 * one, so that tab shows only what the queue is working on. An unknown
 * value is no filter.
 */
export function emailStatusFilter(raw: string | undefined): {
  /** The value to keep in links, undefined when there is no filter. */
  tab: string | undefined;
  filters: Pick<ListEmailsFilters, "status" | "scheduled">;
} {
  if (raw === SCHEDULED_TAB) return { tab: raw, filters: { scheduled: true } };
  if (!isEmailStatus(raw)) return { tab: undefined, filters: {} };
  if (raw === "queued") return { tab: raw, filters: { status: raw, scheduled: false } };
  return { tab: raw, filters: { status: raw } };
}
