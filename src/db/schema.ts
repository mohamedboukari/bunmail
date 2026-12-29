/**
 * Central schema re-export file.
 *
 * Each module defines its own Drizzle pgTable in models/: this file
 * collects them into a single entry point so that:
 * 1. drizzle-kit can discover all tables for migrations
 * 2. The Drizzle client gets full schema for relational queries
 */
export { apiKeys } from "../modules/api-keys/models/api-key.schema.ts";
export { domains } from "../modules/domains/models/domain.schema.ts";
export { emails } from "../modules/emails/models/email.schema.ts";
export { emailEvents } from "../modules/emails/models/email-event.schema.ts";
export { emailAttachments } from "../modules/emails/models/email-attachment.schema.ts";
export { emailTombstones } from "../modules/emails/models/email-tombstone.schema.ts";
export { idempotencyKeys } from "../modules/emails/models/idempotency-key.schema.ts";
export { webhooks } from "../modules/webhooks/models/webhook.schema.ts";
export { webhookDeliveries } from "../modules/webhooks/models/webhook-delivery.schema.ts";
export { templates } from "../modules/templates/models/template.schema.ts";
export { inboundEmails } from "../modules/inbound/models/inbound-email.schema.ts";
export { suppressions } from "../modules/suppressions/models/suppression.schema.ts";
export { smtpSubmissionUsage } from "../modules/smtp-submission/models/smtp-submission-usage.schema.ts";
export { dmarcReports } from "../modules/dmarc-reports/models/dmarc-report.schema.ts";
export { dmarcRecords } from "../modules/dmarc-reports/models/dmarc-record.schema.ts";
export { users } from "../modules/users/models/user.schema.ts";
export { userCredentials } from "../modules/users/models/user-credential.schema.ts";
export { sessions } from "../modules/users/models/session.schema.ts";
export { sessionTokenHistory } from "../modules/users/models/session-token-history.schema.ts";
export { mailboxSetupLinks } from "../modules/mailboxes/models/mailbox-setup-link.schema.ts";
export { userTokens } from "../modules/users/models/user-token.schema.ts";
export { userDevices } from "../modules/users/models/user-device.schema.ts";
export { userRecoveryCodes } from "../modules/users/models/user-recovery-code.schema.ts";
export { auditEvents } from "../modules/audit/models/audit-event.schema.ts";
export { tlsRptReports } from "../modules/tls-rpt/models/tls-rpt-report.schema.ts";
export { tlsRptResults } from "../modules/tls-rpt/models/tls-rpt-result.schema.ts";
export { tlsRptDailySends } from "../modules/tls-rpt/models/tls-rpt-daily-send.schema.ts";
export { tlsRptDestinationSends } from "../modules/tls-rpt/models/tls-rpt-daily-send.schema.ts";
export {
  workspaces,
  workspaceMembers,
} from "../modules/workspaces/models/workspace.schema.ts";
export { workspaceUsage } from "../modules/workspaces/models/workspace-usage.schema.ts";
export { countedBounces } from "../modules/bounces/models/counted-bounce.schema.ts";
