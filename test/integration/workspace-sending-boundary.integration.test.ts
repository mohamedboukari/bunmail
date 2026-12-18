/**
 * The workspace sending boundary (#520), on a real Postgres with two
 * workspaces: a key can never send as another workspace's domain (not at
 * send time, not through the delivery-time name fallback), and the
 * domains API only ever shows, changes or registers the calling key's
 * workspace's domains.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Elysia } from "elysia";
import { eq } from "drizzle-orm";
import { domainsPlugin } from "../../src/modules/domains/domains.plugin.ts";
import { domains } from "../../src/modules/domains/models/domain.schema.ts";
import { DomainAlreadyRegisteredError } from "../../src/modules/domains/errors.ts";
import { createEmail } from "../../src/modules/emails/services/email-create.service.ts";
import { SenderDomainNotRegisteredError } from "../../src/modules/emails/errors.ts";
import { queryDomainByName } from "../../src/modules/emails/services/queue-domain.service.ts";
import { config } from "../../src/config.ts";
import { truncateAll, seed, db } from "./_helpers.ts";
import { readJson } from "../read-json.ts";

const WS_B = "ws_test_b";

/** Mirrors the global onError mapping in src/app.ts for these errors. */
const app = new Elysia()
  .onError(({ error, set }) => {
    if (error instanceof DomainAlreadyRegisteredError) {
      set.status = 409;
      return { success: false, code: error.code };
    }
    return undefined;
  })
  .use(domainsPlugin);

const savedRequireVerified = config.mail.requireVerifiedDomain;

let keyA = { id: "", rawKey: "" };
let keyB = { id: "", rawKey: "" };
let domainA = { id: "", name: "" };

/** Calls the domains API with `key`. */
async function call(
  method: string,
  path: string,
  key: string,
  body?: object,
): Promise<{
  status: number;
  body: { success: boolean; code?: string; data?: unknown };
}> {
  const res = await app.handle(
    new Request(`http://localhost/api/v1/domains${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, body: await readJson(res) };
}

beforeEach(async () => {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  /** Workspace A is the default one; B is the second. Both keys are admin. */
  keyA = await seed.apiKey({ name: "a", isAdmin: true });
  keyB = await seed.apiKey({ name: "b", isAdmin: true, workspaceId: WS_B });
  domainA = await seed.domain({ name: "a-only.example.com" });
});

afterEach(() => {
  Object.assign(config.mail, { requireVerifiedDomain: savedRequireVerified });
});

describe("sending as another workspace's domain (#520)", () => {
  test("refused like an unregistered domain when registration is required", async () => {
    Object.assign(config.mail, { requireVerifiedDomain: true });

    /** Caught explicitly, so the assertion always runs before the test ends. */
    const error: unknown = await createEmail(
      { from: `hello@${domainA.name}`, to: "x@example.org", subject: "s", text: "t" },
      keyB.id,
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SenderDomainNotRegisteredError);
  });

  test("outside production it is never linked to the other workspace's domain", async () => {
    const { email, warnings } = await createEmail(
      { from: `hello@${domainA.name}`, to: "x@example.org", subject: "s", text: "t" },
      keyB.id,
    );
    expect(email.domainId).toBeNull();
    expect(warnings).toContain("domain_unregistered");
  });

  test("the delivery-time name fallback does not find it either", async () => {
    expect(await queryDomainByName(domainA.name, keyB.id)).toBeUndefined();
    expect((await queryDomainByName(domainA.name, keyA.id))?.id).toBe(domainA.id);
  });

  test("a key of the owning workspace still sends with its domain linked", async () => {
    const { email } = await createEmail(
      { from: `hello@${domainA.name}`, to: "x@example.org", subject: "s", text: "t" },
      keyA.id,
    );
    expect(email.domainId).toBe(domainA.id);
  });
});

describe("domains API across workspaces (#520)", () => {
  test("the list only shows the key's own workspace", async () => {
    const domainB = await seed.domain({ name: "b-only.example.com", workspaceId: WS_B });

    const a = await call("GET", "/", keyA.rawKey);
    const b = await call("GET", "/", keyB.rawKey);

    const names = (r: { body: { data?: unknown } }): string[] =>
      Array.isArray(r.body.data)
        ? r.body.data.map((d: unknown) =>
            typeof d === "object" && d !== null ? String(Reflect.get(d, "name")) : "",
          )
        : [];
    expect(names(a)).toEqual([domainA.name]);
    expect(names(b)).toEqual([domainB.name]);
  });

  test("every route on another workspace's domain is 404 and changes nothing", async () => {
    const attempts: [string, string, object?][] = [
      ["GET", `/${domainA.id}`],
      ["PATCH", `/${domainA.id}`, { trackOpens: true }],
      ["POST", `/${domainA.id}/verify`],
      ["POST", `/${domainA.id}/dkim/rotate`],
      ["POST", `/${domainA.id}/dkim/rotate/complete`],
      ["DELETE", `/${domainA.id}/dkim/rotate`],
      ["POST", `/${domainA.id}/tracking-revocation`],
      ["DELETE", `/${domainA.id}`],
    ];
    const [before] = await db.select().from(domains).where(eq(domains.id, domainA.id));

    for (const [method, path, body] of attempts) {
      const { status } = await call(method, path, keyB.rawKey, body);
      expect({ method, path, status }).toEqual({ method, path, status: 404 });
    }

    const [after] = await db.select().from(domains).where(eq(domains.id, domainA.id));
    expect(after).toEqual(before);
  });

  test("registering a name another workspace owns is 409; a new one lands in the key's workspace", async () => {
    const taken = await call("POST", "/", keyB.rawKey, { name: domainA.name });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe("DOMAIN_ALREADY_REGISTERED");

    const created = await call("POST", "/", keyB.rawKey, { name: "new-b.example.com" });
    expect(created.status).toBe(200);
    const [row] = await db
      .select({ workspaceId: domains.workspaceId })
      .from(domains)
      .where(eq(domains.name, "new-b.example.com"));
    expect(row?.workspaceId).toBe(WS_B);
  });
});
