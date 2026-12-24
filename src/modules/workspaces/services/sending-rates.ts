import type { SendingCounts } from "../types/workspace-sending.types.ts";

/**
 * Bounce rate above which the dashboard warns (#250): 2%, a common ceiling
 * before mailbox providers start filtering a sender's mail.
 */
export const BOUNCE_RATE_WARNING_THRESHOLD = 0.02;

/**
 * Complaint rate from which the dashboard warns (#560): 0.1%. Gmail asks
 * bulk senders to stay below it, and never to reach 0.3%.
 */
export const COMPLAINT_RATE_WARNING_THRESHOLD = 0.001;

/**
 * Recipients a period needs before its rates warn: with fewer, a single
 * bounce or complaint is already past both thresholds.
 */
export const MIN_RECIPIENTS_TO_WARN = 100;

/** The rates of a period, as fractions in [0, 1]; `null` when nothing was sent. */
export interface SendingRates {
  bounceRate: number | null;
  complaintRate: number | null;
  bounceRateHigh: boolean;
  complaintRateHigh: boolean;
}

/**
 * Bounces and complaints per recipient (#560). Pure. Both are counted on
 * the day they arrive, so a period can hold one for an email sent before
 * it: a rate never goes over 1.
 */
export function sendingRates(counts: SendingCounts): SendingRates {
  const { recipients, bounces, complaints } = counts;
  if (recipients <= 0) {
    return {
      bounceRate: null,
      complaintRate: null,
      bounceRateHigh: false,
      complaintRateHigh: false,
    };
  }
  const bounceRate = Math.min(1, bounces / recipients);
  const complaintRate = Math.min(1, complaints / recipients);
  const enough = recipients >= MIN_RECIPIENTS_TO_WARN;
  return {
    bounceRate,
    complaintRate,
    bounceRateHigh: enough && bounceRate > BOUNCE_RATE_WARNING_THRESHOLD,
    complaintRateHigh: enough && complaintRate >= COMPLAINT_RATE_WARNING_THRESHOLD,
  };
}

/** A rate as the pages write it: `1.2%`, or `n/a` when nothing was sent. */
export function formatRate(rate: number | null, digits: number): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(digits)}%`;
}
