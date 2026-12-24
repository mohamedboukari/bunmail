/**
 * The limits of a workspace (#559), set by the instance owner. `null` means
 * no limit, the default. The keys are the columns of `workspaces`, the
 * fields of the form and the names in the audit log.
 */
export interface WorkspaceLimits {
  /** Recipients of the emails accepted per UTC day. */
  limitDailyRecipients: number | null;
  /** Recipients of the emails accepted per UTC calendar month. */
  limitMonthlyRecipients: number | null;
  /** Domains it may have. */
  limitDomains: number | null;
  /** Active API keys it may have. */
  limitApiKeys: number | null;
  /** Members it may have; a pending invitation holds a place. */
  limitMembers: number | null;
  /** Attachments of one email, in MB; only ever lowers `ATTACHMENTS_MAX_TOTAL_MB`. */
  limitAttachmentMb: number | null;
}

/** The name of one limit. */
export type WorkspaceLimitName = keyof WorkspaceLimits;

/** Every limit, in the order the Workspaces page shows them. */
export const WORKSPACE_LIMIT_NAMES = [
  "limitDailyRecipients",
  "limitMonthlyRecipients",
  "limitDomains",
  "limitApiKeys",
  "limitMembers",
  "limitAttachmentMb",
] as const satisfies readonly WorkspaceLimitName[];

/** The submitted form: one text field per limit, empty for no limit. */
export type WorkspaceLimitsForm = Record<WorkspaceLimitName, string>;

/** What changed, as the audit log records it: only the limits that did. */
export type WorkspaceLimitChanges = Partial<
  Record<WorkspaceLimitName, { from: number | null; to: number | null }>
>;
