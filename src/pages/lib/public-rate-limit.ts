import { config } from "../../config.ts";
import { logger } from "../../utils/logger.ts";
import { rateLimitBucket, resolveClientIp } from "../../middleware/login-rate-limit.ts";
import {
  checkRateLimit,
  pruneExpiredEntries,
  type RateLimitEntry,
  type RateLimitOptions,
} from "../../middleware/rate-limit-core.ts";

/**
 * A request limit per client IP (an IPv6 client per /64) for a public page
 * (#574). Each call makes a limiter with its own counts. The returned
 * function counts one request and gives the seconds to wait when it is
 * over the limit, else `null`.
 */
export function publicRateLimiter(
  page: string,
  limit: RateLimitOptions,
): (request: Request, socketIp: string | undefined) => number | null {
  const buckets = new Map<string, RateLimitEntry>();
  let lastPrune = Date.now();
  return (request, socketIp) => {
    const now = Date.now();
    /** Swept here at most once a window, so the map cannot grow without a timer. */
    if (now - lastPrune >= limit.windowMs) {
      pruneExpiredEntries(buckets, now, limit.windowMs);
      lastPrune = now;
    }
    const bucket = rateLimitBucket(
      resolveClientIp({
        socketIp,
        forwardedFor: request.headers.get("x-forwarded-for"),
        trustedProxyHops: config.dashboard.trustedProxyHops,
      }),
    );
    const decision = checkRateLimit(buckets, bucket, now, limit);
    if (!decision.limited) return null;
    const { retryAfter } = decision;
    logger.warn("Public page rate limited", {
      page,
      bucket,
      method: request.method,
      retryAfter,
    });
    return retryAfter;
  };
}
