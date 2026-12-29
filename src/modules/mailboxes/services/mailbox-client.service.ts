import type { MailboxSettings } from "../../../config.ts";
import { logger } from "../../../utils/logger.ts";
import type {
  Mailbox,
  MailboxChange,
  MailboxDevice,
  MailboxFailure,
  MailboxRefusal,
  MailboxResult,
  NewMailboxDevice,
} from "../types/mailbox.types.ts";

/**
 * The HTTP client of the mailbox server's management API (#574).
 *
 * Every request goes to the configured origin only: no redirect is
 * followed (the secret would go with it), the time is limited, and the
 * answer is read up to {@link MAX_ANSWER_BYTES} and checked field by field.
 * The SSRF guard is not applied: the operator chose the address, and it is
 * private by design (THREAT_MODEL.md).
 *
 * A request that gets no usable answer is logged once, here, with the
 * method, the path (ids only) and the reason. Never logged: the secret, a
 * body, an address.
 */

/** Longest wait for a list, in milliseconds. */
const READ_TIMEOUT_MS = 10_000;

/**
 * Longest wait for a change, in milliseconds. The server asks its callers
 * for this much: it may wait for BunMail to stop a sending key.
 */
export const CHANGE_TIMEOUT_MS = 40_000;

/** Largest answer read: about 15,000 mailboxes. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

/** Connection errors raised before anything was sent. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH"]);

/** The server's error codes the dashboard has an answer for. */
const REASON_BY_CODE = new Map<string, MailboxRefusal | MailboxFailure>([
  ["USER_NOT_FOUND", "mailbox_not_found"],
  ["DEVICE_NOT_FOUND", "device_not_found"],
  ["USER_EXISTS", "address_taken"],
  ["INVALID_ADDRESS", "invalid_address"],
  ["NOT_CONFIRMED", "not_confirmed"],
  ["DEVICE_NAME_TAKEN", "device_name_taken"],
  ["INVALID_NAME", "invalid_device_name"],
  ["USER_DISABLED", "mailbox_disabled"],
  /** It could not reach BunMail for a sending key: nothing was changed. */
  ["BUNMAIL_UNAVAILABLE", "unreachable"],
  ["UNAUTHORIZED", "secret_refused"],
  ["TOO_MANY_ATTEMPTS", "secret_refused"],
]);

/** Failures of the connection or the server, as opposed to refusals. */
const FAILURES: ReadonlySet<string> = new Set<MailboxFailure>([
  "unreachable",
  "secret_refused",
  "no_answer",
  "unexpected_answer",
]);

/** Whether `reason` is a failure, not the server's refusal of a request. */
export function isMailboxFailure(
  reason: MailboxRefusal | MailboxFailure,
): reason is MailboxFailure {
  return FAILURES.has(reason);
}

interface ApiRequest {
  method: "GET" | "POST" | "DELETE";
  /** Path under `/api/v1`, built from numbers only. */
  path: string;
  body?: Record<string, string>;
  timeoutMs?: number;
}

/** What came back: the status and the parsed JSON, `undefined` when it was none. */
interface ApiAnswer {
  status: number;
  json: unknown;
}

/** A field of a parsed JSON object, `undefined` when there is none. */
function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, name)
    ? Reflect.get(value, name)
    : undefined;
}

/** Parses JSON; `undefined` for anything else (a plain-text 404, a proxy's page). */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads a body up to the cap, or throws: the caller treats it as no usable answer. */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  /** Leaving the loop early, by the throw too, cancels the stream. */
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new AnswerTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The answer was longer than {@link MAX_ANSWER_BYTES}. */
class AnswerTooLargeError extends Error {
  override readonly name = "AnswerTooLargeError";
}

/** The reason of a request that threw. */
function failureOf(error: unknown): MailboxFailure {
  if (error instanceof AnswerTooLargeError) return "unexpected_answer";
  const code = field(error, "code");
  return typeof code === "string" && NOT_CONNECTED.has(code)
    ? "unreachable"
    : "no_answer";
}

/** The reason of an answer that is not a success. */
function reasonOf({ json }: ApiAnswer): MailboxRefusal | MailboxFailure {
  const code = field(json, "code");
  return (typeof code === "string" && REASON_BY_CODE.get(code)) || "unexpected_answer";
}

/** Sends one request and reads its answer. Throws when there is none. */
async function send(server: MailboxSettings, request: ApiRequest): Promise<ApiAnswer> {
  const response = await fetch(`${server.url}/api/v1${request.path}`, {
    method: request.method,
    headers: {
      authorization: `Bearer ${server.secret}`,
      accept: "application/json",
      ...(request.body && { "content-type": "application/json" }),
    },
    ...(request.body && { body: JSON.stringify(request.body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(request.timeoutMs ?? CHANGE_TIMEOUT_MS),
  });
  return { status: response.status, json: parseJson(await readCapped(response)) };
}

/**
 * One request with its outcome. `parse` turns the answer's `data` into the
 * expected value, or returns `undefined` when it is something else.
 */
async function call<T>(
  server: MailboxSettings,
  request: ApiRequest,
  parse: (data: unknown) => T | undefined,
): Promise<MailboxResult<T>> {
  const startedAt = performance.now();
  let status: number | null = null;
  let reason: MailboxRefusal | MailboxFailure;
  let errorName: string | null = null;
  try {
    const answer = await send(server, request);
    status = answer.status;
    if (status >= 200 && status < 300 && field(answer.json, "success") === true) {
      const data = parse(field(answer.json, "data"));
      if (data !== undefined) return { ok: true, data };
      reason = "unexpected_answer";
    } else {
      reason = reasonOf(answer);
    }
  } catch (error: unknown) {
    reason = failureOf(error);
    errorName = error instanceof Error ? error.name : null;
  }
  if (isMailboxFailure(reason)) {
    logger.warn("Mailbox server request failed", {
      method: request.method,
      path: request.path,
      reason,
      status,
      errorName,
      durationMs: Math.round(performance.now() - startedAt),
    });
  }
  return { ok: false, reason };
}

/* ─── Reading the answers ─── */

/** A positive whole number that JavaScript holds exactly. */
function toId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/** A timestamp, `null` for `null`, `undefined` for anything else. */
function toDate(value: unknown): Date | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function toMailbox(value: unknown): Mailbox | undefined {
  const id = toId(field(value, "id"));
  const address = field(value, "address");
  const status = field(value, "status");
  const createdAt = toDate(field(value, "createdAt"));
  if (id === undefined || typeof address !== "string" || !createdAt) return undefined;
  if (status !== "active" && status !== "disabled") return undefined;
  return { id, address, active: status === "active", createdAt };
}

function toDevice(value: unknown): MailboxDevice | undefined {
  const id = toId(field(value, "id"));
  const name = field(value, "name");
  const createdAt = toDate(field(value, "createdAt"));
  const lastUsedAt = toDate(field(value, "lastUsedAt"));
  const revokedAt = toDate(field(value, "revokedAt"));
  const canSend = field(value, "canSend");
  if (id === undefined || typeof name !== "string" || !createdAt) return undefined;
  if (lastUsedAt === undefined || revokedAt === undefined) return undefined;
  if (typeof canSend !== "boolean") return undefined;
  return { id, name, createdAt, lastUsedAt, revokedAt, canSend };
}

/** A list whose every entry is valid: a partial one would hide a mailbox or a device. */
function toList<T>(
  value: unknown,
  parse: (item: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: T[] = [];
  for (const entry of value) {
    const item = parse(entry);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
}

function toChange(value: unknown): MailboxChange | undefined {
  const sendingKeyPending = field(value, "sendingKeyPending");
  return typeof sendingKeyPending === "boolean" ? { sendingKeyPending } : undefined;
}

/** A new device, with the passwords that are in this one answer only. */
function toNewDevice(value: unknown): NewMailboxDevice | undefined {
  const device = toDevice(field(value, "device"));
  const incomingPassword = field(field(value, "imap"), "password");
  const outgoingUserName = field(field(value, "smtp"), "userName");
  const outgoingPassword = field(field(value, "smtp"), "password");
  if (!device || typeof incomingPassword !== "string" || incomingPassword === "") {
    return undefined;
  }
  if (typeof outgoingUserName !== "string" || typeof outgoingPassword !== "string") {
    return undefined;
  }
  return {
    id: device.id,
    name: device.name,
    incomingPassword,
    outgoingUserName,
    outgoingPassword,
  };
}

/* ─── Requests ─── */

/** Every mailbox, sorted by address. */
export function listMailboxes(
  server: MailboxSettings,
): Promise<MailboxResult<Mailbox[]>> {
  return call(
    server,
    { method: "GET", path: "/users", timeoutMs: READ_TIMEOUT_MS },
    (data) => toList(data, toMailbox),
  );
}

/** The devices of a mailbox, oldest first, revoked ones included. */
export function listDevices(
  server: MailboxSettings,
  mailboxId: number,
): Promise<MailboxResult<MailboxDevice[]>> {
  return call(
    server,
    {
      method: "GET",
      path: `/users/${mailboxId}/devices`,
      timeoutMs: READ_TIMEOUT_MS,
    },
    (data) => toList(data, toDevice),
  );
}

/** Creates a mailbox, without a device. */
export function createMailbox(
  server: MailboxSettings,
  address: string,
): Promise<MailboxResult<Mailbox>> {
  return call(server, { method: "POST", path: "/users", body: { address } }, toMailbox);
}

/** Disables or enables a mailbox. */
export function setMailboxActive(
  server: MailboxSettings,
  mailboxId: number,
  active: boolean,
): Promise<MailboxResult<MailboxChange>> {
  const action = active ? "enable" : "disable";
  return call(
    server,
    { method: "POST", path: `/users/${mailboxId}/${action}` },
    toChange,
  );
}

/** Deletes a mailbox and all its mail; `address` must be its own. */
export function deleteMailbox(
  server: MailboxSettings,
  mailboxId: number,
  address: string,
): Promise<MailboxResult<MailboxChange>> {
  return call(
    server,
    { method: "DELETE", path: `/users/${mailboxId}`, body: { address } },
    toChange,
  );
}

/** Revokes a device: it can no longer log in or send. */
export function revokeDevice(
  server: MailboxSettings,
  mailboxId: number,
  deviceId: number,
): Promise<MailboxResult<MailboxChange>> {
  return call(
    server,
    { method: "DELETE", path: `/users/${mailboxId}/devices/${deviceId}` },
    toChange,
  );
}

/** Creates a device named `name`, with a password for reading and one for sending. */
export function createDevice(
  server: MailboxSettings,
  mailboxId: number,
  name: string,
): Promise<MailboxResult<NewMailboxDevice>> {
  return call(
    server,
    { method: "POST", path: `/users/${mailboxId}/devices`, body: { name } },
    toNewDevice,
  );
}
