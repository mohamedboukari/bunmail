import { isIP } from "net";
import { isTrustableInternalIp } from "../utils/ssrf-guard.ts";
import { DEFAULT_WORKSPACE_ID } from "../modules/workspaces/types/workspace.types.ts";

/** The mailbox server's own rule for `MANAGEMENT_API_SECRET`: printable ASCII, no space. */
const MAILBOX_SECRET_RE = /^[\x21-\x7e]{32,512}$/;

/** A workspace id, as `generateId("ws")` and the default workspace write them. */
const WORKSPACE_ID_RE = /^ws_[a-z0-9_]{1,33}$/;

/** A full host name: labels of letters, digits and hyphens, the last one not a number. */
const HOST_NAME_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The bunmail-mailbox server the Mailboxes page manages (#574). */
export interface MailboxSettings {
  /** Its origin, without a trailing slash (e.g. `http://mailbox:8080`). */
  readonly url: string;
  /** Its `MANAGEMENT_API_SECRET`. Opens every mailbox: never logged. */
  readonly secret: string;
  /** The one workspace the server belongs to. */
  readonly workspaceId: string;
  /** The host name mail apps read mail from; `null`: `MAIL_HOSTNAME`. */
  readonly imapHost: string | null;
}

/** The raw environment values {@link readMailboxSettings} reads, injectable for tests. */
interface MailboxEnv {
  url: string | undefined;
  secret: string | undefined;
  workspaceId: string | undefined;
  imapHost: string | undefined;
}

/**
 * Checks `MAILBOX_API_URL` and returns its origin. Plain `http://` is
 * allowed, as the server sits on a private network and has no TLS of its
 * own, but not to a public IP address: the secret would cross the internet
 * in the clear. The value is not echoed, it could hold credentials.
 */
function readMailboxUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      "[config] MAILBOX_API_URL must be an http:// or https:// URL, for example http://mailbox:8080",
    );
  }
  const originOnly =
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  if (!originOnly) {
    throw new Error(
      "[config] MAILBOX_API_URL must be only a scheme, a host and a port, for example http://mailbox:8080",
    );
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (url.protocol === "http:" && isIP(host) !== 0 && !isTrustableInternalIp(host)) {
    throw new Error(
      "[config] MAILBOX_API_URL must use https:// for a public IP address:\n" +
        "  over http:// its secret, which opens every mailbox, could be read on the way.",
    );
  }
  return url.origin;
}

/**
 * Reads the mailbox server's settings (#574): `MAILBOX_API_URL`,
 * `MAILBOX_API_SECRET`, `MAILBOX_WORKSPACE_ID` (default: the first
 * workspace) and `MAILBOX_IMAP_HOST` (default: `MAIL_HOSTNAME`). With neither URL nor secret there is no mailbox server, and
 * the page does not exist. One without the other, or a malformed value,
 * refuses to boot. Exported for tests.
 */
export function readMailboxSettings(
  raw: MailboxEnv = {
    url: process.env["MAILBOX_API_URL"],
    secret: process.env["MAILBOX_API_SECRET"],
    workspaceId: process.env["MAILBOX_WORKSPACE_ID"],
    imapHost: process.env["MAILBOX_IMAP_HOST"],
  },
): MailboxSettings | null {
  const url = raw.url?.trim() ?? "";
  const secret = raw.secret?.trim() ?? "";
  if (url === "" && secret === "") return null;
  if (url === "" || secret === "") {
    throw new Error(
      "[config] MAILBOX_API_URL and MAILBOX_API_SECRET must be set together:\n" +
        "  → Leave both empty when this instance has no mailbox server.",
    );
  }
  if (!MAILBOX_SECRET_RE.test(secret)) {
    throw new Error(
      "[config] MAILBOX_API_SECRET must be 32 to 512 printable characters without spaces:\n" +
        "  → Use the value of MANAGEMENT_API_SECRET of the mailbox server.",
    );
  }
  const workspaceId = raw.workspaceId?.trim() || DEFAULT_WORKSPACE_ID;
  if (!WORKSPACE_ID_RE.test(workspaceId)) {
    throw new Error(
      `[config] MAILBOX_WORKSPACE_ID must be a workspace id such as ${DEFAULT_WORKSPACE_ID}, got "${raw.workspaceId}"`,
    );
  }
  const imapHost = raw.imapHost?.trim().toLowerCase() || null;
  if (imapHost !== null && !HOST_NAME_RE.test(imapHost)) {
    throw new Error(
      `[config] MAILBOX_IMAP_HOST must be a host name such as mail.example.com, without a port, got "${raw.imapHost}"`,
    );
  }
  return { url: readMailboxUrl(url), secret, workspaceId, imapHost };
}
