/**
 * Creating, renaming and switching workspaces (#534), through the real
 * dashboard on a real Postgres:
 *
 * - One account with a different role in two workspaces: a switch changes
 *   what every page shows and what the account may open, for that session.
 * - A workspace the account does not belong to is answered like one that
 *   does not exist.
 * - A form from a page of the workspace that was left does nothing.
 * - Only the instance owner creates and renames, and sees no data doing it.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { eq, notInArray } from "drizzle-orm";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { userTokens } from "../../src/modules/users/models/user-token.schema.ts";
import {
  workspaceMembers,
  workspaces,
} from "../../src/modules/workspaces/models/workspace.schema.ts";
import {
  createWorkspace,
  listWorkspaces,
  renameWorkspace,
} from "../../src/modules/workspaces/services/workspace-admin.service.ts";
import { flashOfResponse } from "../flash-of.ts";
import { truncateAll, seed, db, apiKeys } from "./_helpers.ts";

const app = new Elysia().wrap(withRequestContext).use(pagesPlugin);

const WS_A = "ws_default";
const WS_B = "ws_test_b";
/** Exists, and nobody under test belongs to it. */
const WS_FOREIGN = "ws_test_foreign";

/** Leaves the shared workspaces as the other files expect them. */
async function resetWorkspaces(): Promise<void> {
  await truncateAll();
  await db.delete(workspaces).where(notInArray(workspaces.id, [WS_A, WS_B]));
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await db.update(workspaces).set({ name: "Default" }).where(eq(workspaces.id, WS_A));
  await db.update(workspaces).set({ name: "test-b" }).where(eq(workspaces.id, WS_B));
}

let ownerId = "";
let owner = "";
/** Admin of the default workspace, plain member of B. */
let bothId = "";
let both = "";

beforeEach(async () => {
  await resetWorkspaces();
  await seed.workspace({ id: WS_FOREIGN, slug: "test-foreign" });
  ownerId = (await seed.owner({ email: "instance@example.com" })).id;
  owner = (await seed.session({ userId: ownerId })).token;
  bothId = (await seed.user({ email: "both@example.com", role: "admin" })).id;
  await seed.role(bothId, "member", WS_B);
  both = (await seed.session({ userId: bothId })).token;
});
afterAll(resetWorkspaces);

function get(path: string, token: string): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      headers: { cookie: `bm_session=${token}` },
    }),
  );
}

function post(
  path: string,
  token: string,
  body: Record<string, string> = {},
): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        cookie: `bm_session=${token}`,
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(body).toString(),
    }),
  );
}

const switchTo = (workspaceId: string, token: string): Promise<Response> =>
  post("/dashboard/workspaces/switch", token, { workspaceId });

const html = async (path: string, token: string): Promise<string> =>
  (await get(path, token)).text();

/** The workspace every page says it shows. */
const shownFor = (page: string): string | undefined =>
  /<body[^>]*data-workspace="([^"]*)"/.exec(page)?.[1];

/** The recorded workspace events, oldest first. */
async function events() {
  const rows = await db.select().from(auditEvents).orderBy(auditEvents.occurredAt);
  return rows
    .filter((row) => row.action.startsWith("workspace."))
    .map(({ action, workspaceId, actorId, targetId, targetLabel, metadata }) => ({
      action,
      workspaceId,
      actorId,
      targetId,
      targetLabel,
      metadata,
    }));
}

const admin = () => ({
  userId: ownerId,
  actor: { type: "user" as const, id: ownerId, label: "instance@example.com" },
  ip: null,
  userAgent: null,
});

/* ─── Switching ─── */

describe("switching (#534)", () => {
  /** Every list a member may open that shows the name of something. */
  const LISTS = ["/dashboard/domains", "/dashboard/templates", "/dashboard/emails"];

  test("changes what every page shows, and the role on it", async () => {
    for (const [workspaceId, mark] of [
      [WS_A, "mark-a"],
      [WS_B, "mark-b"],
    ] as const) {
      const key = await seed.apiKey({ name: mark, workspaceId });
      await seed.domain({ name: `${mark}.example.net`, workspaceId });
      await seed.template({ apiKeyId: key.id, name: mark });
      await seed.email({ apiKeyId: key.id, subject: mark });
    }

    const sees = async (own: string, other: string, workspaceId: string) => {
      for (const path of LISTS) {
        const page = await html(path, both);
        expect({
          path,
          own: page.includes(own),
          other: page.includes(other),
          shownFor: shownFor(page),
        }).toEqual({ path, own: true, other: false, shownFor: workspaceId });
      }
    };

    await sees("mark-a", "mark-b", WS_A);
    /** An admin in the default workspace. */
    expect((await get("/dashboard/members", both)).status).toBe(200);

    const response = await switchTo(WS_B, both);
    expect([response.status, response.headers.get("location")]).toEqual([
      302,
      "/dashboard",
    ]);
    await sees("mark-b", "mark-a", WS_B);
    /** A plain member in the other one: no page, no link. */
    expect((await get("/dashboard/members", both)).status).toBe(403);
    expect(await html("/dashboard", both)).not.toContain('href="/dashboard/members"');

    await switchTo(WS_A, both);
    await sees("mark-a", "mark-b", WS_A);
  });

  test("moves this session only", async () => {
    const other = (await seed.session({ userId: bothId })).token;
    await switchTo(WS_B, both);
    expect(shownFor(await html("/dashboard", both))).toBe(WS_B);
    expect(shownFor(await html("/dashboard", other))).toBe(WS_A);
  });

  test("a foreign workspace is answered like one that does not exist", async () => {
    const answers = [];
    for (const id of [WS_FOREIGN, "ws_does_not_exist", ""]) {
      const response = await switchTo(id, both);
      answers.push({
        status: response.status,
        location: response.headers.get("location"),
        body: await response.text(),
      });
      expect(flashOfResponse(response)?.message).toBe("Workspace not found.");
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(shownFor(await html("/dashboard", both))).toBe(WS_A);
    expect(await html("/dashboard?flash=workspace_not_found", both)).toContain(
      "Workspace not found.",
    );
    expect(await events()).toEqual([]);
  });

  test("is recorded in the workspace entered, without the one left", async () => {
    await switchTo(WS_B, both);
    /** Already there: nothing to record. */
    await switchTo(WS_B, both);
    expect(await events()).toEqual([
      {
        action: "workspace.switched",
        workspaceId: WS_B,
        actorId: bothId,
        targetId: WS_B,
        targetLabel: "test-b",
        metadata: null,
      },
    ]);
  });

  test("ends when the account is removed from the workspace", async () => {
    await switchTo(WS_B, both);
    await db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, WS_B));
    expect(shownFor(await html("/dashboard", both))).toBe(WS_A);
    expect(flashOfResponse(await switchTo(WS_B, both))?.message).toBe(
      "Workspace not found.",
    );
  });
});

/* ─── The sidebar ─── */

describe("the sidebar's workspace (#534)", () => {
  const SWITCH_FORM = 'action="/dashboard/workspaces/switch"';
  const LEAVE_FORM = 'action="/dashboard/members/leave"';

  test("one workspace: its name, no menu and no way to lock oneself out", async () => {
    const { id } = await seed.user({ email: "one@example.com", role: "member" });
    const { token } = await seed.session({ userId: id });
    const page = await html("/dashboard", token);
    expect(page).toContain('title="Default">Default</p>');
    expect(page).not.toContain(SWITCH_FORM);
    expect(page).not.toContain(LEAVE_FORM);
    expect(page).not.toContain('href="/dashboard/workspaces"');
  });

  test("several: the others to switch to, escaped, and leaving", async () => {
    await db
      .update(workspaces)
      .set({ name: `<b>"B"</b>` })
      .where(eq(workspaces.id, WS_B));
    const page = await html("/dashboard", both);
    expect(page).toContain(`value="${WS_B}"`);
    expect(page).not.toContain(`value="${WS_A}"`);
    expect(page).not.toContain(WS_FOREIGN);
    expect(page).toContain("&lt;b");
    expect(page).not.toContain("><b>");
    expect(page).toContain(LEAVE_FORM);
  });

  test("a plain member leaves the one it works in and lands in the other", async () => {
    await switchTo(WS_B, both);
    expect((await post(`/dashboard/members/leave?ws=${WS_B}`, both)).status).toBe(302);
    const page = await html("/dashboard", both);
    expect(shownFor(page)).toBe(WS_A);
    expect(page).not.toContain(SWITCH_FORM);
  });

  test("the instance owner is not offered to leave the default workspace", async () => {
    await seed.role(ownerId, "member", WS_B);
    expect(await html("/dashboard", owner)).not.toContain(LEAVE_FORM);
    await switchTo(WS_B, owner);
    expect(await html("/dashboard", owner)).toContain(LEAVE_FORM);
  });
});

/* ─── Two tabs ─── */

describe("a form from a page of the workspace that was left (#534)", () => {
  test("does nothing, and says why", async () => {
    await seed.role(bothId, "admin", WS_B);
    await switchTo(WS_B, both);

    const stale = await post(`/dashboard/invitations?ws=${WS_A}`, both, {
      email: "new@example.org",
      role: "member",
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("content-type")).toContain("text/html");
    const page = await stale.text();
    expect(page).toContain("Nothing was saved");
    /** The page names the workspace it is in now. */
    expect(shownFor(page)).toBe(WS_B);
    expect(await db.select().from(userTokens)).toEqual([]);

    await post(`/dashboard/members/leave?ws=${WS_A}`, both);
    expect(shownFor(await html("/dashboard", both))).toBe(WS_B);

    /** The same form from a page of the current workspace works. */
    await post(`/dashboard/api-keys?ws=${WS_B}`, both, { name: "from-b" });
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.name, "from-b"));
    expect(key?.workspaceId).toBe(WS_B);
  });

  test("still switches, and still saves one's own account", async () => {
    await switchTo(WS_B, both);
    expect(
      (await post(`/dashboard/account/profile?ws=${WS_A}`, both, { name: "Ann" })).status,
    ).toBe(302);
    await post(`/dashboard/workspaces/switch?ws=${WS_FOREIGN}`, both, {
      workspaceId: WS_A,
    });
    expect(shownFor(await html("/dashboard", both))).toBe(WS_A);
  });
});

/* ─── Creating and renaming ─── */

describe("the instance owner's workspaces (#534)", () => {
  test("creating one makes its creator the owner, who can then open it", async () => {
    const response = await post("/dashboard/workspaces", owner, {
      name: "  Équipe   Produit ",
    });
    expect(flashOfResponse(response)?.type).toBe("success");
    const [created] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.name, "Équipe Produit"));
    expect(created).toMatchObject({ slug: "equipe-produit", status: "active" });
    const id = created?.id ?? "";
    expect(id).toMatch(/^ws_[0-9a-f]{24}$/);
    expect(
      await db
        .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, id)),
    ).toEqual([{ userId: ownerId, role: "owner" }]);
    expect(await events()).toEqual([
      {
        action: "workspace.created",
        workspaceId: id,
        actorId: ownerId,
        targetId: id,
        targetLabel: "Équipe Produit",
        metadata: null,
      },
    ]);
    /** Creating does not move the session. */
    expect(shownFor(await html("/dashboard", owner))).toBe(WS_A);
    await switchTo(id, owner);
    expect(shownFor(await html("/dashboard/members", owner))).toBe(id);
  });

  test("the list tells who may open which, and nothing about their data", async () => {
    await seed.domain({ name: "secret.example.net", workspaceId: WS_FOREIGN });
    expect(
      (await listWorkspaces(ownerId)).map(({ id, members, isMember }) => ({
        id,
        members,
        isMember,
      })),
    ).toEqual([
      { id: WS_A, members: 2, isMember: true },
      { id: WS_B, members: 1, isMember: false },
      { id: WS_FOREIGN, members: 0, isMember: false },
    ]);
    const page = await html("/dashboard/workspaces", owner);
    expect(page).toContain("Not a member");
    expect(page).not.toContain("secret.example.net");
    /** Owning the instance opens no workspace. */
    expect(flashOfResponse(await switchTo(WS_B, owner))?.message).toBe(
      "Workspace not found.",
    );
  });

  test("a name is used once, whatever its case, also at the same moment", async () => {
    const results = await Promise.all(
      ["Sales", "sales", "SALES", " Sales "].map((name) =>
        createWorkspace(admin(), name),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual(
      Array.from({ length: 3 }, () => ({ ok: false, reason: "name_taken" })),
    );
    expect(await renameWorkspace(admin(), WS_B, "SALES")).toEqual({
      ok: false,
      reason: "name_taken",
    });
  });

  test("two names with the same slug, or none, both work", async () => {
    for (const name of ["A B", "A-B", "日本", "中国"]) {
      expect((await createWorkspace(admin(), name)).ok).toBe(true);
    }
  });

  test("renaming keeps the slug and is recorded there with the old name", async () => {
    await post(`/dashboard/workspaces/${WS_B}/rename`, owner, { name: "Support" });
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, WS_B));
    expect(row).toMatchObject({ name: "Support", slug: "test-b" });
    /** Only the case: its own name does not count as taken. */
    expect((await renameWorkspace(admin(), WS_B, "SUPPORT")).ok).toBe(true);
    expect(await events()).toMatchObject([
      { action: "workspace.renamed", workspaceId: WS_B, metadata: { from: "test-b" } },
      { action: "workspace.renamed", workspaceId: WS_B, metadata: { from: "Support" } },
    ]);
  });

  test.each([
    [WS_B, "", "invalid_name"],
    [WS_B, "a\u202eb", "invalid_name"],
    [WS_B, "default", "name_taken"],
    [WS_B, "test-b", "unchanged"],
    ["ws_does_not_exist", "New", "not_found"],
  ] as const)("renaming %s to %j is refused: %s", async (id, name, reason) => {
    expect(await renameWorkspace(admin(), id, name)).toEqual({ ok: false, reason });
    expect(await events()).toEqual([]);
  });

  test("an owner who handed the instance over meanwhile changes nothing", async () => {
    const actor = { ...admin(), userId: bothId };
    const refused = { ok: false, reason: "not_instance_owner" } as const;
    expect(await createWorkspace(actor, "Mine")).toEqual(refused);
    expect(await renameWorkspace(actor, WS_B, "Mine")).toEqual(refused);
  });
});
