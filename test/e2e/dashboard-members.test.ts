import { describe, test, expect, beforeEach } from "bun:test";
import {
  OWNER,
  app,
  getWithSession,
  memberAction,
  seedSession,
  setMemberResult,
  useDashboardMocks,
} from "./dashboard-setup.ts";
import { flashOfResponse } from "../flash-of.ts";
import { MEMBER_REFUSAL_FLASH } from "../../src/pages/plugins/members.plugin.tsx";
import { flashMessage } from "../../src/pages/lib/flash.ts";

/** Dashboard E2E: the Members page (#533). Setup, fakes and helpers: `dashboard-setup.ts`. */
useDashboardMocks();

/** Same-origin form POST with a session cookie. */
function post(
  path: string,
  token: string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        cookie: `bm_session=${token}`,
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

const page = async (token: string): Promise<string> =>
  (await getWithSession("/dashboard/members", token)).text();

describe("Dashboard E2E: members (#533)", () => {
  beforeEach(() => {
    setMemberResult({ ok: true });
    memberAction.mockClear();
  });

  test("an owner sees every member, escaped, with the actions it may take", async () => {
    const response = await getWithSession("/dashboard/members", seedSession());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const html = await response.text();
    expect(html).toContain("&lt;b&gt;Ada&lt;/b&gt;");
    expect(html).not.toContain("<b>Ada</b>");
    expect(html).not.toContain("<i>m</i>");
    for (const action of ["role", "owner", "remove"]) {
      expect(html).toContain(`action="/dashboard/members/usr_admin/${action}"`);
    }
    /** Deactivated: cannot become an owner. */
    expect(html).not.toContain('action="/dashboard/members/usr_member/owner"');
    /** Nothing on one's own row; the instance owner does not leave the default workspace. */
    expect(html).toContain("(you)");
    expect(html).not.toContain(`/dashboard/members/${OWNER.userId}/`);
    expect(html).not.toContain('action="/dashboard/members/leave"');
  });

  test("an admin removes members, changes no role, and may leave", async () => {
    const html = await page(seedSession({ userId: "usr_admin", role: "admin" }));
    expect(html).toContain('action="/dashboard/members/usr_member/remove"');
    expect(html).toContain('action="/dashboard/members/leave"');
    expect(html).not.toMatch(/action="\/dashboard\/members\/usr_\w+\/(role|owner)"/);
    expect(html).not.toContain(`/dashboard/members/${OWNER.userId}/`);
  });

  test("a member is refused the page and its actions", async () => {
    const token = seedSession({ userId: "usr_member", role: "member" });
    expect((await getWithSession("/dashboard/members", token)).status).toBe(403);
    for (const [action, fields] of [
      ["role", { role: "admin" }],
      ["owner", { password: "x" }],
      ["remove", {}],
    ] as const) {
      const response = await post(`/dashboard/members/usr_admin/${action}`, token, {
        ...fields,
      });
      expect(response.status).toBe(403);
    }
    expect(memberAction).not.toHaveBeenCalled();
  });

  test("each action goes to the service with the session's workspace and account", async () => {
    const token = seedSession();
    const actor = expect.objectContaining({
      workspaceId: "ws_default",
      userId: OWNER.userId,
    });
    const cases = [
      ["role", { role: "admin" }, ["admin"], "Role changed to admin."],
      ["role", { role: "member" }, ["member"], "Role changed to member."],
      [
        "owner",
        { password: "secret-pass" },
        ["secret-pass", expect.anything()],
        "Role changed to owner.",
      ],
      ["remove", {}, [], flashMessage("member_removed")],
    ] as const;
    for (const [action, fields, extra, message] of cases) {
      memberAction.mockClear();
      const response = await post(`/dashboard/members/usr_admin/${action}`, token, {
        ...fields,
        /** Ignored: the workspace is never read from the request. */
        workspaceId: "ws_other",
      });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).not.toContain("secret-pass");
      expect(flashOfResponse(response)?.message).toBe(message);
      expect(memberAction.mock.calls[0]).toEqual([actor, "usr_admin", ...extra]);
    }
  });

  test("leaving goes to the home page, for any role", async () => {
    const token = seedSession({ userId: "usr_member", role: "member" });
    const response = await post("/dashboard/members/leave", token);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/dashboard");
    expect(memberAction.mock.calls[0]?.[0]).toMatchObject({ userId: "usr_member" });
  });

  test("every refusal: an error flash, or the 403 page where no button leads", async () => {
    const token = seedSession();
    const forbidden = new Set([
      "actor_inactive",
      "self",
      "role_not_allowed",
      "invalid_role",
    ]);
    const isRefusal = (key: string): key is keyof typeof MEMBER_REFUSAL_FLASH =>
      key in MEMBER_REFUSAL_FLASH;
    const refusals = Object.keys(MEMBER_REFUSAL_FLASH).filter(isRefusal);
    expect(refusals.length).toBeGreaterThan(forbidden.size);
    for (const reason of refusals) {
      setMemberResult({ ok: false, reason });
      const response = await post("/dashboard/members/usr_admin/remove", token);
      const message = flashMessage(MEMBER_REFUSAL_FLASH[reason]);
      if (forbidden.has(reason)) {
        expect(response.status).toBe(403);
        continue;
      }
      expect(response.status).toBe(302);
      expect(flashOfResponse(response)).toEqual({ message, type: "error" });
    }
  });
});
