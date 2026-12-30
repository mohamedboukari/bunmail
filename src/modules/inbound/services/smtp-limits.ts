import { rateLimitBucket } from "../../../middleware/login-rate-limit.ts";

/**
 * How much of this process the SMTP listeners may use at once (#587): open
 * sessions and bytes of messages that are being received. The per-IP limit on
 * new connections (`SMTP_RATE_LIMIT_*`) is something else: it counts
 * connections over time, not open ones.
 *
 * Always in this process's memory, never in Redis: they protect the memory
 * and the sockets of this replica.
 */

const MB = 1024 * 1024;

/** The limits of one listener. */
export interface SmtpSessionLimits {
  /** Open sessions of all clients. */
  total: number;
  /** Open sessions of one client: an IPv4 address or an IPv6 /64. */
  perClient: number;
}

/** The limits on the messages the inbound receiver holds in memory. */
export interface ReceiveBufferLimits {
  /** Bytes of all messages. */
  total: number;
  /** Bytes of the messages of one client. */
  perClient: number;
  /** A message up to this size is never refused, so everyday mail arrives while the rest is used up. */
  alwaysAccepted: number;
}

/** The limits of the inbound receiver; tests pass smaller ones to `start()`. */
export interface ReceiverLimits {
  sessions: SmtpSessionLimits;
  buffer: ReceiveBufferLimits;
  /** How long one session may last. Senders open a new one for more mail. */
  sessionMaxMs: number;
}

export const INBOUND_LIMITS: ReceiverLimits = {
  sessions: { total: 500, perClient: 50 },
  buffer: { total: 100 * MB, perClient: 40 * MB, alwaysAccepted: 256 * 1024 },
  sessionMaxMs: 15 * 60 * 1000,
};

export const SUBMISSION_SESSION_LIMITS: SmtpSessionLimits = {
  total: 500,
  perClient: 100,
};

/**
 * `maxClients` of smtp-server for a total. The library counts a connection
 * from its first moment and refuses it without a log line, ours starts after
 * the reverse DNS lookup: a little room lets ours answer first.
 */
export function libraryMaxClients(limits: SmtpSessionLimits): number {
  return limits.total + 100;
}

/** Which limit a refused session hit. */
export type SessionRefusal = "total" | "client";

/** Counts the open sessions of one listener. */
export class OpenSessions {
  /** The client of each open session, by session id. */
  private readonly clients = new Map<string, string>();
  private readonly perClient = new Map<string, number>();

  constructor(private readonly limits: SmtpSessionLimits) {}

  get size(): number {
    return this.clients.size;
  }

  /**
   * Counts a session, or says which limit refuses it (nothing is counted
   * then). `limitClient` false counts it for the total only, for a relay in
   * front of the listener that brings the mail of everybody.
   */
  open(sessionId: string, ip: string, limitClient = true): SessionRefusal | null {
    if (this.clients.size >= this.limits.total) return "total";
    const client = rateLimitBucket(ip);
    const open = this.perClient.get(client) ?? 0;
    if (limitClient && open >= this.limits.perClient) return "client";
    this.clients.set(sessionId, client);
    this.perClient.set(client, open + 1);
    return null;
  }

  /** Forgets a session. One that was refused or is already gone is ignored. */
  close(sessionId: string): void {
    const client = this.clients.get(sessionId);
    if (client === undefined) return;
    this.clients.delete(sessionId);
    const open = (this.perClient.get(client) ?? 1) - 1;
    if (open > 0) this.perClient.set(client, open);
    else this.perClient.delete(client);
  }
}

/** The bytes one message holds in a {@link ReceiveBuffer}. */
export interface BufferedMessage {
  /** Counts more bytes; false when they are over a limit and the message must be refused. */
  add(bytes: number): boolean;
  /** Gives all bytes of the message back. Safe to call again. */
  release(): void;
}

/** Counts the bytes of the messages a listener holds in memory. */
export class ReceiveBuffer {
  private total = 0;
  private readonly perClient = new Map<string, number>();

  constructor(private readonly limits: ReceiveBufferLimits) {}

  get bytes(): number {
    return this.total;
  }

  /** Starts a message. `limitClient` as in {@link OpenSessions.open}. */
  message(ip: string, limitClient = true): BufferedMessage {
    const client = rateLimitBucket(ip);
    let held = 0;
    let released = false;
    const count = (bytes: number): void => {
      this.total += bytes;
      const ofClient = (this.perClient.get(client) ?? 0) + bytes;
      if (ofClient > 0) this.perClient.set(client, ofClient);
      else this.perClient.delete(client);
    };
    return {
      add: (bytes) => {
        if (released) return false;
        held += bytes;
        count(bytes);
        if (held <= this.limits.alwaysAccepted) return true;
        if (this.total > this.limits.total) return false;
        return !limitClient || (this.perClient.get(client) ?? 0) <= this.limits.perClient;
      },
      release: () => {
        if (released) return;
        released = true;
        count(-held);
      },
    };
  }
}
