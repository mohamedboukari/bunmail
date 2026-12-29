import { lookup, resolve4, resolve6, resolveMx } from "dns/promises";
import { logger } from "../../../utils/logger.ts";
import { redactEmailsInText } from "../../../utils/redact.ts";
import { classifySendFailure } from "../../../utils/smtp-error.ts";
import type { DaneHost } from "../types/dane.types.ts";
import { resolveMxAddresses, type LookupAll } from "./mx-address.ts";
import {
  SMTP_SESSION_DEADLINE_MS,
  type MxSessionOutcome,
  type MxSessionTransaction,
} from "./mx-transport.ts";

/**
 * Where a recipient domain's mail goes, and how an attempt works through
 * those places (#250).
 *
 * **Resolution** ({@link resolveMxRoute}), on every attempt, never cached:
 *
 * - MX hosts: sorted by preference, ties in random order (RFC 5321 5.1).
 * - A null MX (`MX 0 .`, RFC 7505, or any empty exchange): terminal, the
 *   domain accepts no mail.
 * - No MX records: the domain's own A/AAAA records, as one host of
 *   preference 0 (the implicit MX, RFC 5321 5.1). No address records
 *   either: terminal.
 * - NXDOMAIN (`ENOTFOUND`), or a name that cannot exist, such as one with
 *   a label over 63 characters (`EBADNAME` since Bun 1.5, #583): terminal.
 *   The address records are checked first here too: Bun before 1.5 reports
 *   a name without MX records as `ENOTFOUND` (Bun 1.5 and Node say
 *   `ENODATA`), and one that exists gets its implicit MX.
 * - Any other resolver error (`ESERVFAIL`, `ETIMEOUT`, `ECONNREFUSED`,
 *   `EAI_AGAIN`, ...): temporary, retried on the queue's backoff and
 *   resolved again then.
 *
 * **Failover** ({@link deliverWithFailover}): host after host, address
 * after address (at most {@link MAX_MX_HOSTS_PER_ATTEMPT} hosts and
 * {@link MAX_ADDRESSES_PER_HOST} addresses each), within one session
 * deadline. Only a connection-level failure or a `421` moves on; any other
 * reply from a server that answered decides the attempt.
 *
 * Config-free: the mailer passes the session runner and the lock, and the
 * DNS lookups are replaceable ({@link setMxRouteDeps}), so this unit-tests
 * with stubs and no `mock.module`.
 */

/** Most MX hosts one attempt tries (#250). */
export const MAX_MX_HOSTS_PER_ATTEMPT = 5;

/** Most addresses one attempt tries per MX host (#250). */
export const MAX_ADDRESSES_PER_HOST = 2;

/** Longest one DNS lookup may take; past it, the lookup counts as `ETIMEOUT`. */
const DNS_LOOKUP_TIMEOUT_MS = 15_000;

/** One MX record as `dns/promises` returns it. */
interface MxRecord {
  exchange: string;
  priority: number;
}

/** The DNS lookups, the tie order and the SMTP port, replaceable in tests. */
export interface MxRouteDeps {
  resolveMx: (domain: string) => Promise<MxRecord[]>;
  resolve4: (hostname: string) => Promise<string[]>;
  resolve6: (hostname: string) => Promise<string[]>;
  /** Address lookup of an MX host, see `resolveMxAddresses`. */
  lookup: LookupAll;
  /** Orders MX hosts of equal preference. */
  random: () => number;
  /** SMTP port of an MX host: 25. Tests point each host at a local server. */
  smtpPort: (mxHost: string) => number;
  timeoutMs: number;
}

const realDeps: MxRouteDeps = {
  /** Called through, so a replaced `dns/promises` export is honoured. */
  resolveMx: (domain) => resolveMx(domain),
  resolve4: (hostname) => resolve4(hostname),
  resolve6: (hostname) => resolve6(hostname),
  lookup: (host) => lookup(host, { all: true }),
  random: () => Math.random(),
  smtpPort: () => 25,
  timeoutMs: DNS_LOOKUP_TIMEOUT_MS,
};

let deps: MxRouteDeps = realDeps;

/** Replaces the DNS lookups (tests), or restores the real ones with `null`. */
export function setMxRouteDeps(override: Partial<MxRouteDeps> | null): void {
  deps = override === null ? realDeps : { ...realDeps, ...override };
}

/** What resolving a recipient domain gave, for one attempt. */
export type MxRoute =
  | {
      kind: "hosts";
      /** MX hosts in the order to try them; the domain itself for an implicit MX. */
      hosts: string[];
      /** No MX records: `hosts` is the domain, delivered to its A/AAAA records. */
      implicit: boolean;
    }
  /** The domain cannot receive mail: the entry fails, without retries. */
  | { kind: "failed"; error: string }
  /** The lookup failed for now: the entry is retried, and resolved again then. */
  | { kind: "retry"; error: string };

/** DNS codes that are an answer (the name or the record does not exist), not a failure. */
const NO_RECORDS = new Set(["ENOTFOUND", "ENODATA", "EBADNAME"]);

/** The `code` of a DNS error (`ENOTFOUND`, `ESERVFAIL`, ...), if it has one. */
function dnsCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

/**
 * A DNS lookup, rejected with an `ETIMEOUT` error past `timeoutMs`. Also
 * bounds the MTA-STS TXT lookup (`mta-sts.ts`, #250).
 */
export async function withTimeout<T>(
  lookupPromise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("DNS lookup timed out"), { code: "ETIMEOUT" }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([lookupPromise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** An MX exchange as a host name: trimmed, lowercased, without the trailing dot. */
function hostName(exchange: string): string {
  return exchange.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * MX hosts in the order to try them (RFC 5321 5.1): lowest preference
 * first, hosts of equal preference in random order (each gets a random
 * key, then one stable sort), a host listed twice kept once.
 */
export function orderMxHosts(records: MxRecord[], random: () => number): string[] {
  const ordered = records
    .map((record) => ({
      host: hostName(record.exchange),
      preference: record.priority,
      tie: random(),
    }))
    .toSorted((a, b) => a.preference - b.preference || a.tie - b.tie)
    .map(({ host }) => host);
  return [...new Set(ordered)];
}

/**
 * Resolves where `domain`'s mail goes for this attempt (#250), see the
 * module comment. Never throws.
 */
export async function resolveMxRoute(
  domain: string,
  routeDeps: MxRouteDeps = deps,
): Promise<MxRoute> {
  let records: MxRecord[];
  try {
    records = await withTimeout(routeDeps.resolveMx(domain), routeDeps.timeoutMs);
  } catch (error) {
    const code = dnsCode(error);
    if (code !== undefined && NO_RECORDS.has(code)) {
      return implicitMx(domain, code, routeDeps);
    }
    return {
      kind: "retry",
      error: `${domain}: MX lookup failed temporarily (${code ?? "unknown error"}); will retry`,
    };
  }
  if (records.length === 0) return implicitMx(domain, "ENODATA", routeDeps);
  if (records.some((record) => hostName(record.exchange) === "")) {
    return { kind: "failed", error: `${domain}: domain does not accept mail (null MX)` };
  }
  return {
    kind: "hosts",
    hosts: orderMxHosts(records, routeDeps.random),
    implicit: false,
  };
}

/**
 * The implicit MX (RFC 5321 5.1): `domain` has no MX records (`mxCode`
 * is how the MX lookup said so), so its own A/AAAA records receive its
 * mail. Their addresses are looked up again, and checked like any MX
 * host's, when the attempt connects.
 */
async function implicitMx(
  domain: string,
  mxCode: string,
  routeDeps: MxRouteDeps,
): Promise<MxRoute> {
  const answers = await Promise.allSettled([
    withTimeout(routeDeps.resolve4(domain), routeDeps.timeoutMs),
    withTimeout(routeDeps.resolve6(domain), routeDeps.timeoutMs),
  ]);
  if (answers.some((a) => a.status === "fulfilled" && a.value.length > 0)) {
    return { kind: "hosts", hosts: [hostName(domain)], implicit: true };
  }
  for (const answer of answers) {
    if (answer.status !== "rejected") continue;
    const code = dnsCode(answer.reason);
    if (code === undefined || !NO_RECORDS.has(code)) {
      return {
        kind: "retry",
        error: `${domain}: address lookup failed temporarily (${code ?? "unknown error"}); will retry`,
      };
    }
  }
  return {
    kind: "failed",
    error:
      mxCode === "ENODATA"
        ? `${domain}: domain has no MX or address records`
        : `${domain}: domain does not exist`,
  };
}

/**
 * Whether a failed transaction moves on to the next address or host
 * (#250): a connection-level failure (refused, timed out, reset, a TLS
 * stall, no greeting: no SMTP reply at all) or a `421` (the server is
 * closing the channel). Any other reply came from a server that answered,
 * and decides the attempt.
 */
export function failsOver(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  const responseCode: unknown = Reflect.get(error, "responseCode");
  if (typeof responseCode === "number") return responseCode === 421;
  if (/^421[ -]/m.test(error.message)) return true;
  return classifySendFailure(error) === null;
}

/** One transaction's outcome after failover, and the MX host it ended on. */
export interface RoutedOutcome extends MxSessionOutcome {
  /** The MX host of the outcome; `null` when no host could be connected to. */
  mxHost: string | null;
  /**
   * Set when the transaction was not attempted because its provider
   * bucket's rate budget was spent (#250): ms until the bucket's next
   * token. No `error`: a deferral is not a failure.
   */
  deferredMs?: number;
}

/** One SMTP session to one address of an MX host, see `runMxSession`. */
export type SessionRunner = (session: {
  address: string;
  mxHost: string;
  port: number;
  transactions: MxSessionTransaction[];
  deadlineMs: number;
  /** DANE for this host (#345), from the `resolveHost` of the attempt; `null` without. */
  dane: DaneHost | null;
}) => Promise<MxSessionOutcome[]>;

/** How one MX host is reached (#345): its checked addresses, and DANE when it applies. */
export interface HostRoute {
  /** The addresses to try, in order, already through the address check. */
  addresses: string[];
  dane: DaneHost | null;
}

/**
 * Resolves one MX host just before it is tried (#345, DANE): throws to
 * skip the host (the error is its failure, with no SMTP reply, so a
 * transaction left without a host is retried).
 */
export type HostResolver = (mxHost: string, port: number) => Promise<HostRoute>;

/**
 * The per-bucket lock, see `withMxLock`: held around one session, never
 * across hosts. Keyed by the provider bucket of the host (`bucketOf`).
 */
export type MxLock = <T>(bucket: string, fn: () => Promise<T>) => Promise<T>;

/**
 * The rate budget of a provider bucket (#250, `rate-budget.ts`): takes up
 * to `count` tokens and says how many it got, and, short of `count`, how
 * long until the next one. Asynchronous when the budget is shared (#391).
 */
export type MxAdmit = (
  bucket: string,
  count: number,
) => { granted: number; waitMs: number } | Promise<{ granted: number; waitMs: number }>;

/** The error of an attempt whose session time ran out before every host was tried. */
function attemptDeadlineError(deadlineMs: number): Error {
  return new Error(
    `SMTP session exceeded ${Math.round(deadlineMs / 1000)} s and was closed`,
  );
}

/**
 * `work`, rejected with the attempt's deadline error once `budgetMs` has
 * passed (#345: a DANE host resolution). The work itself goes on in the
 * background until its own timeouts end it; its result is then ignored.
 */
async function withinBudget<T>(
  work: Promise<T>,
  budgetMs: number,
  deadlineMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(attemptDeadlineError(deadlineMs)),
      Math.max(0, budgetMs),
    );
  });
  /** A late failure of the abandoned work must not be an unhandled rejection. */
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Takes a rate token from `bucket` for every transaction not yet charged to
 * it on this attempt (#250), in order. Returns the transactions left
 * without one, with the wait until the bucket's next token; none without a
 * budget.
 */
async function admitTransactions(
  transactions: MxSessionTransaction[],
  bucket: string,
  charged: Map<string, Set<string>>,
  admit: MxAdmit | undefined,
): Promise<Map<string, number>> {
  const deferred = new Map<string, number>();
  if (admit === undefined) return deferred;
  const uncharged = transactions.filter((t) => !charged.get(t.key)?.has(bucket));
  if (uncharged.length === 0) return deferred;
  const { granted, waitMs } = await admit(bucket, uncharged.length);
  uncharged.forEach((t, index) => {
    if (index < granted) {
      const buckets = charged.get(t.key) ?? new Set<string>();
      buckets.add(bucket);
      charged.set(t.key, buckets);
    } else {
      deferred.set(t.key, waitMs);
    }
  });
  return deferred;
}

/** A failure's message for a debug line: no recipient address in it (#260). */
function reasonOf(error: unknown): string {
  return redactEmailsInText(error instanceof Error ? error.message : String(error));
}

/**
 * Delivers `transactions` to the first of `hosts` that takes them (#250).
 *
 * Hosts are tried in order (at most {@link MAX_MX_HOSTS_PER_ATTEMPT}), and
 * each host's checked addresses in order (at most
 * {@link MAX_ADDRESSES_PER_HOST}). A transaction moves on only when
 * {@link failsOver} says so; an accepted one, or one a server answered
 * with any other reply, is done. The transactions still pending go to the
 * next address together.
 *
 * All sessions of one attempt share one deadline (`deadlineMs`, counted
 * while sessions run, not while waiting for a lock). `lock` is taken per
 * session, keyed by the provider bucket of the host connected to
 * (`bucketOf`, #250), so no lock is held while another host is tried.
 *
 * **Rate budget (#250):** with `admit`, each session first takes one token
 * per transaction from its bucket's budget, inside the lock, just before
 * connecting. A transaction already charged to that bucket on this attempt
 * (it failed over from another address or host of the same bucket) is not
 * charged again. A transaction without a token is not attempted and does
 * not fail over: its outcome carries `deferredMs` and no error, and the
 * queue defers its email. The others go ahead.
 *
 * Never throws: every transaction gets an outcome. One left without a
 * host carries the last failure (connection error, refused host, or the
 * deadline), which has no SMTP reply, so it is retried.
 */
export async function deliverWithFailover(args: {
  /** For log lines: the recipient domain(s) of these transactions. */
  domain: string;
  hosts: string[];
  transactions: MxSessionTransaction[];
  allowPrivate: boolean;
  runSession: SessionRunner;
  lock: MxLock;
  /** The throttle key of an MX host (`providerBucket`); the host itself by default. */
  bucketOf?: (mxHost: string) => string;
  /** The rate budget (`MAIL_MX_RATE_PER_MIN`); none when absent. */
  admit?: MxAdmit;
  /** The preferred address family (`MAIL_IP_FAMILY`), 4 by default. */
  ipFamily?: 4 | 6;
  deadlineMs?: number;
  /**
   * Most MX hosts tried, at most {@link MAX_MX_HOSTS_PER_ATTEMPT} (the
   * default): a TLS report (#345) tries fewer, so hostile MX hosts cannot
   * hold the report job for long.
   */
  maxHosts?: number;
  /**
   * Resolves each host in place of the address check (#345: a domain under
   * DANE, whose hosts' addresses and TLSA records come from the trusted
   * resolver). Absent: `resolveMxAddresses`, no DANE.
   */
  resolveHost?: HostResolver;
  routeDeps?: MxRouteDeps;
}): Promise<RoutedOutcome[]> {
  const routeDeps = args.routeDeps ?? deps;
  const deadlineMs = args.deadlineMs ?? SMTP_SESSION_DEADLINE_MS;
  const bucketOf = args.bucketOf ?? ((mxHost: string) => mxHost);
  const maxHosts = Math.min(
    args.maxHosts ?? MAX_MX_HOSTS_PER_ATTEMPT,
    MAX_MX_HOSTS_PER_ATTEMPT,
  );
  let budgetMs = deadlineMs;
  const done = new Map<string, RoutedOutcome>();
  /** The buckets each transaction already took a rate token from on this attempt. */
  const charged = new Map<string, Set<string>>();
  /** Latest failure of each transaction still pending. */
  const lastFailure = new Map<string, RoutedOutcome>();
  let pending = args.transactions;

  if (args.hosts.length > maxHosts) {
    logger.debug("MX hosts beyond the per-attempt cap not tried", {
      domain: args.domain,
      skipped: args.hosts.slice(maxHosts),
    });
  }

  for (const mxHost of args.hosts.slice(0, maxHosts)) {
    if (pending.length === 0 || budgetMs <= 0) break;
    const port = routeDeps.smtpPort(mxHost);
    let addresses: string[];
    let dane: DaneHost | null = null;
    try {
      if (args.resolveHost === undefined) {
        addresses = await resolveMxAddresses(mxHost, {
          allowPrivate: args.allowPrivate,
          lookup: routeDeps.lookup,
          family: args.ipFamily ?? 4,
        });
      } else {
        /**
         * Under DANE (#345) the host's DNS lookups are part of the attempt:
         * their time comes out of the session budget, and they are cut off
         * when it runs out, so DNS can never stretch the attempt deadline.
         */
        const startedAt = Date.now();
        try {
          ({ addresses, dane } = await withinBudget(
            args.resolveHost(mxHost, port),
            budgetMs,
            deadlineMs,
          ));
        } finally {
          budgetMs -= Date.now() - startedAt;
        }
      }
    } catch (error) {
      /** Never connected: no session, so nothing known about TLS. */
      logger.debug("MX host skipped", {
        domain: args.domain,
        mxHost,
        reason: reasonOf(error),
      });
      for (const t of pending) {
        lastFailure.set(t.key, { key: t.key, error, tls: null, mxHost: null });
      }
      continue;
    }
    if (addresses.length > MAX_ADDRESSES_PER_HOST) {
      logger.debug("MX host addresses beyond the per-host cap not tried", {
        mxHost,
        skipped: addresses.length - MAX_ADDRESSES_PER_HOST,
      });
    }

    const bucket = bucketOf(mxHost);
    for (const address of addresses.slice(0, MAX_ADDRESSES_PER_HOST)) {
      if (pending.length === 0 || budgetMs <= 0) break;
      const candidates = pending;
      const outcomes = await args.lock(bucket, async () => {
        /** The budget may have run out while this waited for the lock. */
        if (budgetMs <= 0) {
          const error = attemptDeadlineError(deadlineMs);
          return candidates.map((t) => ({ key: t.key, error, tls: null }));
        }
        const deferredMs = await admitTransactions(
          candidates,
          bucket,
          charged,
          args.admit,
        );
        for (const [key, waitMs] of deferredMs) {
          done.set(key, { key, tls: null, mxHost, deferredMs: waitMs });
        }
        const sessionTransactions = candidates.filter((t) => !deferredMs.has(t.key));
        if (sessionTransactions.length === 0) return [];
        const startedAt = Date.now();
        try {
          return await args.runSession({
            address,
            mxHost,
            port,
            transactions: sessionTransactions,
            deadlineMs: budgetMs,
            dane,
          });
        } finally {
          budgetMs -= Date.now() - startedAt;
        }
      });

      const movingOn: MxSessionOutcome[] = [];
      for (const outcome of outcomes) {
        if (outcome.error !== undefined && failsOver(outcome.error)) {
          movingOn.push(outcome);
          lastFailure.set(outcome.key, { ...outcome, mxHost });
        } else {
          done.set(outcome.key, { ...outcome, mxHost });
        }
      }
      pending = pending.filter((t) => !done.has(t.key));
      if (movingOn.length > 0) {
        logger.debug("MX address failed, trying the next", {
          domain: args.domain,
          mxHost,
          address,
          transactions: movingOn.length,
          reason: reasonOf(movingOn[0]?.error),
        });
      }
    }
  }

  return args.transactions.map(
    (t) =>
      done.get(t.key) ??
      lastFailure.get(t.key) ?? {
        key: t.key,
        error: new Error(`${args.domain}: no MX host could be tried`),
        tls: null,
        mxHost: null,
      },
  );
}
