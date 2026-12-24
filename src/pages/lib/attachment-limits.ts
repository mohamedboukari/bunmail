import { BYTES_PER_MB } from "../../config/smtp.ts";
import { MAX_ATTACHMENTS } from "../../modules/emails/services/attachments.ts";
import { attachmentBytesOfWorkspace } from "../../modules/emails/services/workspace-send-limit.service.ts";

/**
 * The attachment limits the Send form shows (#488): the same ones the
 * server enforces on every send (`validateAttachments`), the workspace's own
 * included (#559), so the hint never promises more than a send accepts.
 */
export async function sendFormAttachmentLimits(
  workspaceId: string,
): Promise<{ maxFiles: number; maxTotalMb: number }> {
  return {
    maxFiles: MAX_ATTACHMENTS,
    maxTotalMb: Math.floor(
      (await attachmentBytesOfWorkspace(workspaceId)) / BYTES_PER_MB,
    ),
  };
}
