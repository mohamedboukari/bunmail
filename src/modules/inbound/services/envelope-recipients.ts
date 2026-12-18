/**
 * The envelope recipients a received message is stored with (#506).
 *
 * Takes the RCPT TO addresses that are left once BunMail's own `unsub+`
 * and `b+` addresses are handled, and returns them lowercased, trimmed and
 * deduplicated, in the order the sending server gave them. Lowercasing the
 * local part loses nothing: inbound mail is accepted per domain, never per
 * local part. Empty strings (a null reverse path never reaches RCPT TO, but
 * nothing else guarantees it) are dropped.
 */
export function normalizeEnvelopeRecipients(addresses: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const address of addresses) {
    const normalized = address.trim().toLowerCase();
    if (normalized !== "") seen.add(normalized);
  }
  return [...seen];
}
