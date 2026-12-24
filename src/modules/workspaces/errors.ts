import { countOf } from "../../utils/plural.ts";

/** What a workspace has no more room for (#559). */
export type LimitedResource = "domains" | "api_keys";

const REFUSALS = {
  domains: {
    code: "DOMAIN_LIMIT_REACHED",
    text: (limit: number) =>
      `This workspace may have at most ${countOf(limit, "domain")}. Delete one first, or contact the operator of this BunMail instance.`,
  },
  api_keys: {
    code: "API_KEY_LIMIT_REACHED",
    text: (limit: number) =>
      `This workspace may have at most ${countOf(limit, "active API key")}. Revoke one first, or contact the operator of this BunMail instance.`,
  },
} as const;

/**
 * The workspace already has as many domains or active API keys as its limit
 * allows (#559). Mapped to `403` with its `code` by the global error
 * handler; the dashboard shows its own banner. Nothing was created.
 */
export class WorkspaceLimitReachedError extends Error {
  override readonly name = "WorkspaceLimitReachedError";
  readonly status = 403;
  readonly code: (typeof REFUSALS)[LimitedResource]["code"];

  constructor(
    readonly resource: LimitedResource,
    readonly limit: number,
  ) {
    super(REFUSALS[resource].text(limit));
    this.code = REFUSALS[resource].code;
  }
}
