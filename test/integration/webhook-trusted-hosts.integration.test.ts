/**
 * Trusted internal webhook hosts (#538) against a real Postgres, the real
 * delivery worker and a real local receiver: an admin key's webhook reaches
 * a listed `host:port` on loopback, a restricted key's never does, and the
 * key is checked again at every attempt.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { config } from "../../src/config.ts";
import { apiKeys } from "../../src/modules/api-keys/models/api-key.schema.ts";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { webhooks } from "../../src/modules/webhooks/models/webhook.schema.ts";
import { runPollCycle } from "../../src/modules/webhooks/services/webhook-delivery-worker.service.ts";
import { signPayload } from "../../src/modules/webhooks/services/webhook-dispatch.service.ts";
import { createWebhook } from "../../src/modules/webhooks/services/webhook.service.ts";
import { generateId } from "../../src/utils/id.ts";
import { BlockedUrlError } from "../../src/utils/ssrf-guard.ts";
import { db, seed, truncateAll } from "./_helpers.ts";

interface Received {
  host: string | null;
  signature: string | null;
  timestamp: string | null;
  body: string;
}

/** The API as `src/app.ts` mounts it, without its global error handler. */
const app = new Elysia().use(apiPlugins);

const saved = config.webhookDelivery.trustedInternalHosts;
const received: Received[] = [];
let server: ReturnType<typeof Bun.serve>;
let url = "";

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push({
        host: req.headers.get("host"),
        signature: req.headers.get("x-bunmail-signature"),
        timestamp: req.headers.get("x-bunmail-timestamp"),
        body: await req.text(),
      });
      return new Response("ok");
    },
  });
  url = `http://127.0.0.1:${server.port}/webhooks/bunmail`;
});

afterAll(async () => {
  Object.assign(config.webhookDelivery, { trustedInternalHosts: saved });
  await server.stop(true);
});

beforeEach(async () => {
  await truncateAll();
  received.length = 0;
  Object.assign(config.webhookDelivery, {
    trustedInternalHosts: new Set([`127.0.0.1:${server.port}`]),
  });
});

/** Queues one due delivery for a webhook. */
async function enqueue(webhookId: string): Promise<string> {
  const id = generateId("wdl");
  await db.insert(webhookDeliveries).values({
    id,
    webhookId,
    event: "email.received",
    payload: JSON.stringify({
      event: "email.received",
      data: { inboundEmailId: "inb_1" },
    }),
    nextAttemptAt: new Date(Date.now() - 60_000),
  });
  return id;
}

async function deliveryRow(id: string) {
  const [row] = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, id));
  return row;
}

describe("creating a webhook to a trusted internal host", () => {
  test("an admin key may, for the exact host and port", async () => {
    const { id } = await seed.apiKey({ isAdmin: true });
    const { webhook } = await createWebhook({ url, events: ["email.received"] }, id);
    expect(webhook.url).toBe(url);
  });

  test("another port, or an unlisted host, is refused and nothing is stored", async () => {
    const { id } = await seed.apiKey({ isAdmin: true });
    for (const other of ["http://127.0.0.1:1/hook", "https://10.0.0.5/hook"]) {
      const outcome = await createWebhook(
        { url: other, events: ["email.received"] },
        id,
      ).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(BlockedUrlError);
    }
    expect(await db.select().from(webhooks)).toHaveLength(0);
  });

  test("a restricted key gets the refusal of any private address", async () => {
    const { id } = await seed.apiKey({ isAdmin: false });
    const refusal = async (target: string): Promise<string> => {
      try {
        await createWebhook({ url: target, events: ["email.sent"] }, id);
      } catch (error) {
        if (error instanceof BlockedUrlError) return error.message;
        throw error;
      }
      return "not refused";
    };
    /** The same words for a listed and an unlisted host: the list stays private. */
    expect(await refusal(url)).toBe(await refusal("http://127.0.0.1:1/hook"));
    expect(await refusal(url)).toMatch(/https/);
    expect(await db.select().from(webhooks)).toHaveLength(0);
  });

  test("over REST: the key that authenticates decides", async () => {
    const post = (rawKey: string): Promise<Response> =>
      app.handle(
        new Request("http://localhost/api/v1/webhooks", {
          method: "POST",
          headers: {
            authorization: `Bearer ${rawKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ url, events: ["email.sent"] }),
        }),
      );
    const admin = await seed.apiKey({ isAdmin: true });
    const restricted = await seed.apiKey({ isAdmin: false });
    expect((await post(admin.rawKey)).status).toBe(200);
    /** `src/app.ts` maps the refusal to 422 `WEBHOOK_URL_BLOCKED`. */
    expect((await post(restricted.rawKey)).ok).toBe(false);
    expect(await db.select().from(webhooks)).toHaveLength(1);
  });
});

describe("delivering to a trusted internal host", () => {
  test("the worker reaches the receiver with a valid signature", async () => {
    const { id } = await seed.apiKey({ isAdmin: true });
    const { webhook, secret } = await createWebhook(
      { url, events: ["email.received"] },
      id,
    );
    const deliveryId = await enqueue(webhook.id);
    await runPollCycle();

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.host).toBe(`127.0.0.1:${server.port}`);
    expect(request?.signature).toBe(
      signPayload(request?.timestamp ?? "", request?.body ?? "", secret),
    );
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: "delivered" });
  });

  test("a key demoted after the webhook was created no longer reaches it", async () => {
    const { id } = await seed.apiKey({ isAdmin: true });
    const { webhook } = await createWebhook({ url, events: ["email.received"] }, id);
    const deliveryId = await enqueue(webhook.id);
    await db.update(apiKeys).set({ isAdmin: false }).where(eq(apiKeys.id, id));
    await runPollCycle();

    expect(received).toHaveLength(0);
    const row = await deliveryRow(deliveryId);
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row?.lastError).toMatch(/https|private/);
  });

  test("a host taken off the list is refused at the next attempt", async () => {
    const { id } = await seed.apiKey({ isAdmin: true });
    const { webhook } = await createWebhook({ url, events: ["email.received"] }, id);
    await enqueue(webhook.id);
    Object.assign(config.webhookDelivery, { trustedInternalHosts: new Set() });
    await runPollCycle();
    expect(received).toHaveLength(0);
  });
});
