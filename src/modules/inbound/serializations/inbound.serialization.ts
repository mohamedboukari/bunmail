import type {
  InboundAttachmentMeta,
  InboundEmailSummary,
} from "../types/inbound.types.ts";

/**
 * Shape of an inbound email in API responses.
 * Omits the raw message (`rawMessage`, `rawMessageBytes`) to keep response sizes small.
 */
export interface SerializedInboundEmail {
  id: string;
  /** The first `From:` header address (set by the sender): display only. */
  from: string;
  /** The first `To:` header address (set by the sender): display only. */
  to: string;
  /**
   * Every envelope recipient the message was accepted for (#506),
   * lowercased; BCC and aliases included. Empty for mail received before
   * BunMail stored it.
   */
  envelopeRecipients: string[];
  /** MAIL FROM (#585); `""` is the null sender, null is not recorded. */
  envelopeFrom: string | null;
  /** IP address of the server that delivered the message (#585), or null. */
  remoteIp: string | null;
  /** The name that server gave in HELO/EHLO (#585), not verified, or null. */
  helo: string | null;
  subject: string | null;
  html: string | null;
  text: string | null;
  receivedAt: Date;
  /** Attachment metadata (#486); only on the single-email response. */
  attachments?: SerializedInboundAttachment[];
}

/** One attachment of a received email in API responses (#486). */
export interface SerializedInboundAttachment {
  position: number;
  filename: string;
  contentType: string;
  size: number;
  contentId: string | null;
}

/** Maps attachment metadata to the API shape (`size`, like outbound). */
export function serializeInboundAttachment(
  attachment: InboundAttachmentMeta,
): SerializedInboundAttachment {
  return {
    position: attachment.position,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.sizeBytes,
    contentId: attachment.contentId,
  };
}

/**
 * Transforms a raw database inbound email row into the API response shape.
 * Strips the raw RFC 822 source: consumers can fetch it via GET /:id/raw
 * if they need it in the future.
 */
export function serializeInboundEmail(
  /** A full row or a list summary (#504): the raw message is never serialized. */
  email: InboundEmailSummary,
  attachments?: InboundAttachmentMeta[],
): SerializedInboundEmail {
  return {
    id: email.id,
    from: email.fromAddress,
    to: email.toAddress,
    envelopeRecipients: email.envelopeRecipients,
    envelopeFrom: email.envelopeFrom,
    remoteIp: email.remoteIp,
    helo: email.helo,
    subject: email.subject,
    html: email.html,
    text: email.textContent,
    receivedAt: email.receivedAt,
    ...(attachments === undefined
      ? {}
      : { attachments: attachments.map(serializeInboundAttachment) }),
  };
}
