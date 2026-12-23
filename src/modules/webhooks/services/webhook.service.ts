import { eq, and, asc, sql } from "drizzle-orm";
import { randomBytes } from "crypto";
import { db } from "../../../db/index.ts";
import { webhooks } from "../models/webhook.schema.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { InboundEventsRequireAdminError, WebhookLimitReachedError } from "../errors.ts";
import { encryptSecret } from "../../../utils/crypto.ts";
import { generateId } from "../../../utils/id.ts";
import { logger } from "../../../utils/logger.ts";
import { redactUrl } from "../../../utils/redact.ts";
import {
  assertPublicWebhookUrl,
  isTrustedWebhookUrl,
  NO_TRUSTED_HOSTS,
} from "../../../utils/ssrf-guard.ts";
import { config } from "../../../config.ts";
import type { Webhook, CreateWebhookInput } from "../types/webhook.types.ts";
import { keyWorkspace } from "../../workspaces/services/key-workspace.service.ts";

/**
 * Events delivered to admin keys' webhooks only (`{ adminOnly: true, workspaceId }`):
 * inbound mail and domains have no owning API key (#130, #250).
 */
const ADMIN_ONLY_EVENTS: ReadonlySet<string> = new Set([
  "email.received",
  "domain.verified",
  "domain.verification_failed",
]);

/**
 * The trusted internal hosts (#538) this key may point a webhook at: the
 * operator's list for an admin key, none for a restricted one, which then
 * gets the same refusal as for any private address. The key is only read
 * when the URL is on the list. Every delivery attempt checks the key again,
 * so a key demoted right after this stops reaching the host.
 */
async function trustedHostsFor(
  url: string,
  apiKeyId: string,
): Promise<ReadonlySet<string>> {
  const trustedHosts = config.webhookDelivery.trustedInternalHosts;
  if (!isTrustedWebhookUrl(url, trustedHosts)) return NO_TRUSTED_HOSTS;
  const [key] = await db
    .select({ isAdmin: apiKeys.isAdmin })
    .from(apiKeys)
    .where(eq(apiKeys.id, apiKeyId));
  if (key?.isAdmin === true) return trustedHosts;
  logger.warn("Webhook to a trusted internal host refused: not an admin key", {
    apiKeyId,
  });
  return NO_TRUSTED_HOSTS;
}

/**
 * Creates a new webhook endpoint.
 * Generates a random signing secret that the consumer uses to verify payloads.
 *
 * @param input - Endpoint URL and subscribed events
 * @param apiKeyId - Owner API key (scopes the events it receives)
 * @param createdByUserId - Who created it (#219): the dashboard user, or
 *   the calling key's user over REST. Attribution only; null = the owner.
 * @returns The webhook row AND the secret (shown once, like API keys).
 */
export async function createWebhook(
  input: CreateWebhookInput,
  apiKeyId: string,
  createdByUserId: string | null = null,
): Promise<{ webhook: Webhook; secret: string }> {
  /**
   * SSRF guard (#128): reject URLs that aren't https (unless http is opted
   * in) or that resolve to a private/loopback/link-local/metadata address,
   * before we ever store or deliver to them. Throws `BlockedUrlError`,
   * mapped to HTTP 422 by the global error handler.
   */
  const trustedHosts = await trustedHostsFor(input.url, apiKeyId);
  await assertPublicWebhookUrl(
    input.url,
    config.webhookDelivery.allowInsecureHttp,
    trustedHosts,
  );

  const id = generateId("whk");
  const secret = randomBytes(32).toString("hex");
  const maxPerKey = config.webhookDelivery.maxPerApiKey;

  /**
   * The count and the insert run in one transaction holding a lock on the
   * owning key's row (#258), so parallel creates for one key queue up
   * behind each other and cannot all pass the count. `FOR NO KEY UPDATE`
   * leaves foreign-key checks (`FOR KEY SHARE`: this insert, emails sent
   * with the key) unblocked; an update of the key row waits for the
   * few milliseconds the transaction takes.
   */
  const webhook = await db.transaction(async (tx) => {
    const [key] = await tx
      .select({ isAdmin: apiKeys.isAdmin })
      .from(apiKeys)
      .where(eq(apiKeys.id, apiKeyId))
      .for("no key update");

    /**
     * Inbound and domain events are admin-only: they have no owning API
     * key, so only admin keys may subscribe to them. Checked here (not in
     * the route) so the REST API and the dashboard enforce it alike.
     */
    if (input.events.some((event) => ADMIN_ONLY_EVENTS.has(event)) && !key?.isAdmin) {
      throw new InboundEventsRequireAdminError();
    }

    const [counted] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(webhooks)
      .where(eq(webhooks.apiKeyId, apiKeyId));
    const existing = counted?.count ?? 0;
    if (existing >= maxPerKey) {
      logger.warn("Webhook not created: API key at its webhook limit", {
        apiKeyId,
        existing,
        limit: maxPerKey,
      });
      throw new WebhookLimitReachedError(maxPerKey);
    }

    logger.info("Creating webhook", {
      id,
      url: redactUrl(input.url),
      events: input.events,
      apiKeyId,
      createdByUserId,
      /** The URL is on the operator's list of internal hosts (#538). */
      trustedInternalHost: trustedHosts.size > 0,
    });

    const [created] = await tx
      .insert(webhooks)
      .values({
        id,
        apiKeyId,
        workspaceId: keyWorkspace(apiKeyId),
        url: input.url,
        events: input.events,
        /** Only the ciphertext is stored (#259); the caller gets the raw secret once. */
        secret: encryptSecret(secret, config.dkimEncryptionKey),
        createdByUserId,
      })
      .returning();
    return created;
  });

  return { webhook: webhook!, secret };
}

/**
 * Lists one page of an API key's webhooks, oldest first (#258), with the
 * key's total for the pagination meta.
 */
export async function listWebhooks(
  apiKeyId: string,
  pagination: { page: number; limit: number },
): Promise<{ data: Webhook[]; total: number }> {
  const owned = eq(webhooks.apiKeyId, apiKeyId);
  const [data, [counted]] = await Promise.all([
    db
      .select()
      .from(webhooks)
      .where(owned)
      .orderBy(asc(webhooks.createdAt), asc(webhooks.id))
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(webhooks)
      .where(owned),
  ]);
  return { data, total: counted?.count ?? 0 };
}

/**
 * Lists a workspace's webhooks, across its API keys: used by the dashboard
 * (#527), which also finds a webhook or a delivery through this list, so
 * another workspace's is never found.
 */
export async function listWorkspaceWebhooks(workspaceId: string): Promise<Webhook[]> {
  return db.select().from(webhooks).where(eq(webhooks.workspaceId, workspaceId));
}

/**
 * Deletes a webhook, scoped to the requesting API key.
 */
export async function deleteWebhook(
  id: string,
  apiKeyId: string,
): Promise<Webhook | undefined> {
  logger.info("Deleting webhook", { id, apiKeyId });

  const [webhook] = await db
    .delete(webhooks)
    .where(and(eq(webhooks.id, id), eq(webhooks.apiKeyId, apiKeyId)))
    .returning();

  return webhook;
}

/**
 * Looks up a single webhook by id, scoped to an API key.
 * Used by the deliveries endpoint to disambiguate "no deliveries yet"
 * from "wrong id / wrong key" before returning a 404.
 */
export async function findWebhookById(
  id: string,
  apiKeyId: string,
): Promise<Webhook | undefined> {
  const [row] = await db
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.id, id), eq(webhooks.apiKeyId, apiKeyId)))
    .limit(1);
  return row;
}
