/** The two periods a workspace's sends are limited over (#559), both in UTC. */
export type SendPeriod = "day" | "month";

/**
 * Seconds until the count of `period` restarts: the next 00:00 UTC, or
 * 00:00 UTC on the first of the next month. At least 1, so a `Retry-After`
 * never says "now".
 */
export function secondsUntilRestart(period: SendPeriod, now: Date): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  /** `Date.UTC` carries an overflowing day or month into the next one. */
  const restart =
    period === "day"
      ? Date.UTC(year, month, now.getUTCDate() + 1)
      : Date.UTC(year, month + 1, 1);
  return Math.max(1, Math.ceil((restart - now.getTime()) / 1000));
}
