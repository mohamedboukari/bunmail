import type { InboundEmailSummary } from "../../modules/inbound/types/inbound.types.ts";

/**
 * Who a received email was delivered to, for the inbound lists (#527): the
 * envelope recipients of this workspace's copy. Its `to_address` is the
 * first `To:` header address, written by the sender, and on a message sent
 * to two workspaces it can name an address of the other one. Rows from
 * before #506 have no envelope recipients and show the header address.
 */
export function deliveredToLabel(
  email: Pick<InboundEmailSummary, "envelopeRecipients" | "toAddress">,
): string {
  return email.envelopeRecipients.length > 0
    ? email.envelopeRecipients.join(", ")
    : email.toAddress;
}
