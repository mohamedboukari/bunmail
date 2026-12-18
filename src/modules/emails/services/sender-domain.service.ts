import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { domains } from "../../domains/models/domain.schema.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { domainNameIs } from "../../domains/services/domain.service.ts";
import {
  verifyDomain,
  type VerificationResult,
} from "../../domains/services/dns-verification.service.ts";
import type { Domain } from "../../domains/types/domain.types.ts";
import { config } from "../../../config.ts";
import { logger } from "../../../utils/logger.ts";
import {
  SenderDomainNotRegisteredError,
  SenderDomainUnverifiedError,
} from "../errors.ts";
import type { SenderDomainWarning } from "../types/email.types.ts";

/**
 * How long a failed inline DKIM re-verification is trusted (#245). Within
 * this window a send from the same domain is refused without another DNS
 * lookup, so a client retrying in a loop cannot make every request query
 * DNS. Verifying the domain from the dashboard or API updates the stored
 * flag, which is read first, so a fixed record is honoured at once.
 */
export const UNVERIFIED_RECHECK_MS = 5 * 60 * 1000;

/** In-process memory of inline re-verifications, keyed by domain id. */
export interface RecheckCache {
  /** Epoch ms until which a failed re-verification is trusted. */
  unverifiedUntil: Map<string, number>;
  /** Re-verifications in progress: concurrent sends share one lookup. */
  inFlight: Map<string, Promise<VerificationResult | null>>;
}

/** Injected by tests; production uses {@link defaultDeps}. */
export interface SenderDomainDeps {
  /** Re-runs SPF/DKIM/DMARC DNS checks and stores the new flags. */
  verify: (domain: Domain) => Promise<VerificationResult>;
  now: () => number;
  cache: RecheckCache;
}

/**
 * Process-wide cache. Bounded by the number of registered domains (an
 * operator-controlled set), so it needs no eviction beyond expiry.
 */
const sharedCache: RecheckCache = { unverifiedUntil: new Map(), inFlight: new Map() };

const defaultDeps: SenderDomainDeps = {
  /**
   * Looked up per call, not captured, so a test spy on the module applies.
   * Without the MTA-STS policy fetch (#472): it could hold the send up to
   * 10 s, and Verify and the daily loop check it.
   */
  verify: (domain) => verifyDomain(domain, undefined, { skipMtaSts: true }),
  now: Date.now,
  cache: sharedCache,
};

/** Result of {@link checkSenderDomain}. */
interface SenderDomainCheck {
  /** The registered domain's id, or null when unregistered (development). */
  domainId: string | null;
  warnings: SenderDomainWarning[];
  /**
   * The domain's open and click tracking opt-in (#187), read with the
   * row, or null when the domain is not registered.
   */
  tracking: { opens: boolean; clicks: boolean } | null;
}

/** IDs carried into every log line of the check. */
interface SendIds {
  id: string;
  apiKeyId: string;
}

/** One warning per DNS record that is not verified, DKIM first. */
function warningsFor(flags: VerificationResult): SenderDomainWarning[] {
  const warnings: SenderDomainWarning[] = [];
  if (!flags.dkim) warnings.push("dkim_unverified");
  if (!flags.spf) warnings.push("spf_unverified");
  if (!flags.dmarc) warnings.push("dmarc_unverified");
  return warnings;
}

/**
 * Runs the verifier once and records the outcome: a failure (or a thrown
 * error, treated as a failure) is remembered for
 * {@link UNVERIFIED_RECHECK_MS}, a success clears any memory.
 */
async function runRecheck(
  domain: Domain,
  ids: SendIds,
  deps: SenderDomainDeps,
): Promise<VerificationResult | null> {
  try {
    const result = await deps.verify(domain);
    if (result.dkim) deps.cache.unverifiedUntil.delete(domain.id);
    else deps.cache.unverifiedUntil.set(domain.id, deps.now() + UNVERIFIED_RECHECK_MS);
    return result;
  } catch (error: unknown) {
    /** By name only: a drizzle error's message embeds its query parameters. */
    logger.warn("Inline DKIM re-verification failed", {
      ...ids,
      domainId: domain.id,
      domain: domain.name,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    deps.cache.unverifiedUntil.set(domain.id, deps.now() + UNVERIFIED_RECHECK_MS);
    return null;
  }
}

/**
 * Re-verifies a domain whose stored DKIM flag is false, at most once per
 * {@link UNVERIFIED_RECHECK_MS} per domain. Returns the fresh flags, or
 * null when a recent failure is remembered or the check threw.
 */
async function recheckDomain(
  domain: Domain,
  ids: SendIds,
  deps: SenderDomainDeps,
): Promise<VerificationResult | null> {
  const until = deps.cache.unverifiedUntil.get(domain.id);
  if (until !== undefined) {
    if (until > deps.now()) {
      logger.debug("DKIM re-verification skipped: recent failure remembered", {
        ...ids,
        domainId: domain.id,
      });
      return null;
    }
    deps.cache.unverifiedUntil.delete(domain.id);
  }

  const pending = deps.cache.inFlight.get(domain.id);
  if (pending) return pending;

  const check = runRecheck(domain, ids, deps).finally(() => {
    deps.cache.inFlight.delete(domain.id);
  });
  deps.cache.inFlight.set(domain.id, check);
  return check;
}

/**
 * The workspace of an API key, as a subquery (#520): the domain lookups
 * compare against it in the same statement, so scoping costs no extra
 * round trip and cannot be skipped by a caller.
 */
export function keyWorkspace(apiKeyId: string): SQL {
  return sql`(select ${apiKeys.workspaceId} from ${apiKeys} where ${apiKeys.id} = ${apiKeyId})`;
}

/**
 * Resolves the sender domain of a send (#245): links the registered
 * domain for DKIM signing and reports which of its DNS records are not
 * verified.
 *
 * - Unregistered: rejected with {@link SenderDomainNotRegisteredError}
 *   in production or when `REQUIRE_VERIFIED_DOMAIN=true`; otherwise
 *   (development) allowed with a `domain_unregistered` warning.
 * - Registered with DKIM unverified and `REQUIRE_VERIFIED_DOMAIN=true`:
 *   re-verified inline once (see {@link recheckDomain}); still
 *   unverified → {@link SenderDomainUnverifiedError}.
 * - Otherwise allowed, with a warning per unverified record.
 *
 * Only a domain of the sending key's own workspace counts (#520): another
 * workspace's domain is treated exactly like an unregistered one, so a key
 * can never get mail signed with another workspace's DKIM key, and the
 * answer does not reveal that the domain exists elsewhere.
 */
export async function checkSenderDomain(
  name: string,
  ids: SendIds,
  deps: SenderDomainDeps = defaultDeps,
): Promise<SenderDomainCheck> {
  const [domain] = await db
    .select()
    .from(domains)
    .where(and(domainNameIs(name), eq(domains.workspaceId, keyWorkspace(ids.apiKeyId))))
    .limit(1);
  const requireVerified = config.mail.requireVerifiedDomain;

  if (!domain) {
    if (config.env === "production" || requireVerified) {
      logger.warn("Send blocked: sender domain not registered", { ...ids, domain: name });
      throw new SenderDomainNotRegisteredError(name);
    }
    return { domainId: null, warnings: ["domain_unregistered"], tracking: null };
  }

  let flags: VerificationResult = {
    spf: domain.spfVerified,
    dkim: domain.dkimVerified,
    dmarc: domain.dmarcVerified,
  };

  if (!flags.dkim && requireVerified) {
    const fresh = await recheckDomain(domain, ids, deps);
    if (!fresh?.dkim) {
      logger.warn("Send blocked: sender domain DKIM not verified", {
        ...ids,
        domainId: domain.id,
        domain: name,
      });
      throw new SenderDomainUnverifiedError(name);
    }
    flags = fresh;
  }

  return {
    domainId: domain.id,
    warnings: warningsFor(flags),
    tracking: { opens: domain.trackOpens, clicks: domain.trackClicks },
  };
}
