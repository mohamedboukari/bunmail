import { isWaitingScheduled } from "../../modules/emails/services/schedule-time.ts";

/** The question before an email goes to trash: a scheduled one is cancelled by it (#539). */
export function trashConfirmText(
  email: Parameters<typeof isWaitingScheduled>[0],
): string {
  return isWaitingScheduled(email)
    ? "Move this email to trash? It is scheduled and will be cancelled for good."
    : "Move this email to trash?";
}
