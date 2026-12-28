import { randomBytes } from "crypto";

type IdPrefix =
  | "msg"
  | "ws" // workspace (#534); the default one is the fixed `ws_default`
  | "key"
  | "dom"
  | "whk"
  | "tpl"
  | "inb"
  | "sup"
  | "dmr" // DMARC report (#41)
  | "dmrec" // DMARC report record (per source IP, #41)
  | "wdl" // webhook delivery (persisted retry queue, #30)
  | "smu" // SMTP submission usage (per key/day counters, #123)
  | "usr" // dashboard user account (#214)
  | "crd" // user credential: password, TOTP, passkey, OAuth link (#214)
  | "ses" // dashboard session (#214)
  | "msl" // setup link of a mailbox (#574)
  | "utk" // one-time token: owner setup, invite, password reset (#214)
  | "udv" // browser an account signed in from (#282)
  | "rcv" // TOTP recovery code (#220)
  | "aud" // audit log event (#221)
  | "idk" // idempotency key on the send API (#188)
  | "att" // attachment of an outbound email (#181)
  | "drv" // one run of the domain DNS re-verification loop (#250)
  | "dbl" // one run of the DNSBL self-check of the sending IPs (#250)
  | "drc" // one run of the DANE_RESOLVER self-check (#426)
  | "trp" // TLS-RPT report: one policy domain and UTC day (#345)
  | "trr" // TLS-RPT result counter of a report (#345)
  | "trj" // one run of the TLS-RPT report job (#345)
  | "evt"; // open or click event of an outbound email (#187)

/**
 * Generates a prefixed unique ID.
 * Format: `<prefix>_<24 hex chars>` (12 random bytes = 24 hex = ~96 bits of entropy)
 *
 * Examples: msg_a1b2c3d4e5f6a1b2c3d4e5f6, key_..., dom_...
 */
export function generateId(prefix: IdPrefix): string {
  const random = randomBytes(12).toString("hex");
  return `${prefix}_${random}`;
}
