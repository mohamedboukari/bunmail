import { isIP } from "net";
import type { SMTPServerSession } from "smtp-server";

/**
 * Who delivered a received message (#585), as the SMTP session saw it. A
 * program that checks SPF, blocklists or spam needs these three, and none of
 * them is in the message: its `Received` and `From` headers are written by
 * the sender.
 */
export interface SendingServer {
  /** IP address of the connecting server, or null when there is no usable one. */
  remoteIp: string | null;
  /** The name it gave in HELO/EHLO, lowercase. A claim, never verified. */
  helo: string | null;
  /** MAIL FROM; an empty string is the null sender (`<>`) of bounces. */
  envelopeFrom: string | null;
}

/** Reads the sending server from the session a message arrived in. */
export function sendingServerOf(
  session: Pick<SMTPServerSession, "remoteAddress" | "hostNameAppearsAs" | "envelope">,
): SendingServer {
  /** An IPv6 link-local address can carry a zone (`%eth0`), which only means something on this host. */
  const ip = session.remoteAddress.replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "");
  const { mailFrom } = session.envelope;
  return {
    remoteIp: isIP(ip) === 0 ? null : ip,
    helo: session.hostNameAppearsAs || null,
    envelopeFrom: mailFrom ? mailFrom.address : null,
  };
}
