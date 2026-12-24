/** What a workspace sent over a period, and what came back (#560). */
export interface SendingCounts {
  /** Recipients of the emails accepted (to, cc and bcc). */
  recipients: number;
  /** Recipients whose mail bounced: one `email.bounced` each. */
  bounces: number;
  /** Recipients who reported an email as spam. */
  complaints: number;
}

/** A workspace's usage and reputation (#560): numbers only, no email or address. */
export interface WorkspaceSending {
  /** Recipients accepted since 00:00 UTC. */
  today: number;
  /** Recipients accepted since the 1st, 00:00 UTC. */
  thisMonth: number;
  /** The limits on both (#559); `null` is no limit. */
  dailyLimit: number | null;
  monthlyLimit: number | null;
  /** Today and the 29 UTC days before it. */
  last30Days: SendingCounts;
}
