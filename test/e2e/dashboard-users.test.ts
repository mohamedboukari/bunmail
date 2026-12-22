import { describe, test, expect, beforeEach } from "bun:test";
import {
  OWNER,
  accountAction,
  app,
  getWithSession,
  memberAction,
  seedSession,
  setAccountResult,
  setOwnerlessWorkspaces,
  useDashboardMocks,
} from "./dashboard-setup.ts";
import { flashOfResponse } from "../flash-of.ts";

/** Dashboard E2E: users. Setup, fakes and helpers: `dashboard-setup.ts` (#291). */
useDashboardMocks();

describe("Dashboard E2E: users", () => {
  describe("Users (#218)", () => {
    /** Same-origin form POST with a session cookie. */
    const postWithSession = (
      path: string,
      token: string,
      fields: Record<string, string> = {},
    ): Promise<Response> =>
      app.handle(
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

    beforeEach(() => {
      setAccountResult({ ok: true });
      accountAction.mockClear();
    });

    test("the owner sees every account, escaped, with the actions it may take", async () => {
      const response = await getWithSession("/dashboard/users", seedSession());
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("&lt;b&gt;Ada&lt;/b&gt;");
      expect(html).toContain("&lt;i&gt;m&lt;/i&gt;@example.com");
      expect(html).not.toContain("<b>Ada</b>");
      expect(html).not.toContain("<i>m</i>");
      expect(html).toContain("(you)");
      /** Workspace names are escaped; roles change on the Members page (#533). */
      expect(html).toContain("&lt;u&gt;Default&lt;/u&gt; (admin)");
      expect(html).not.toContain("<u>Default</u>");
      expect(html).not.toContain("/dashboard/users/usr_admin/role");
      /** The admin row: deactivate, transfer, remove. */
      expect(html).toContain('action="/dashboard/users/usr_admin/deactivate"');
      expect(html).toContain('action="/dashboard/users/usr_admin/transfer"');
      expect(html).toContain('action="/dashboard/users/usr_admin/remove"');
      /** The disabled member: reactivate, not deactivate. */
      expect(html).toContain('action="/dashboard/users/usr_member/reactivate"');
      expect(html).not.toContain('action="/dashboard/users/usr_member/deactivate"');
      expect(html).not.toContain('action="/dashboard/users/usr_member/transfer"');
      /** Nothing on the owner's own row. */
      expect(html).not.toContain(`/dashboard/users/${OWNER.userId}/`);
      expect(html).not.toContain("have no active owner");
    });

    test("a workspace without an active owner gets a form listing the active accounts (#533)", async () => {
      setOwnerlessWorkspaces([{ id: "ws_lost", name: "<b>Lost</b>" }]);
      try {
        const html = await (
          await getWithSession("/dashboard/users", seedSession())
        ).text();
        expect(html).toContain("have no active owner");
        expect(html).toContain("&lt;b&gt;Lost&lt;/b&gt;");
        expect(html).toContain('action="/dashboard/workspaces/ws_lost/owner"');
        expect(html).toContain('<option value="usr_admin">');
        /** Deactivated: not offered. */
        expect(html).not.toContain('<option value="usr_member">');
      } finally {
        setOwnerlessWorkspaces([]);
      }
    });

    test("an admin and a member get 403 on the page and on every action, and no service is called", async () => {
      memberAction.mockClear();
      for (const role of ["admin", "member"] as const) {
        const token = seedSession({ userId: `usr_${role}`, role });
        expect((await getWithSession("/dashboard/users", token)).status).toBe(403);
        for (const path of [
          "/dashboard/users/usr_x/deactivate",
          "/dashboard/users/usr_x/reactivate",
          "/dashboard/users/usr_x/remove",
          "/dashboard/users/usr_x/transfer",
          "/dashboard/workspaces/ws_x/owner",
        ]) {
          const response = await postWithSession(path, token, {
            userId: "usr_x",
            confirm: "x",
            password: "x",
          });
          expect(response.status).toBe(403);
        }
      }
      expect(accountAction).not.toHaveBeenCalled();
      expect(memberAction).not.toHaveBeenCalled();
    });

    test("an applied action redirects with a success flash", async () => {
      const response = await postWithSession(
        "/dashboard/users/usr_admin/deactivate",
        seedSession(),
      );
      expect(response.status).toBe(302);
      /** A code in the URL, the message on the page (#421). */
      expect(response.headers.get("location")).toBe(
        "/dashboard/users?flash=account_deactivated",
      );
      expect(flashOfResponse(response)).toEqual({
        message: "Account deactivated and signed out.",
        type: "success",
      });
      /** The request's client goes along, for the audit log (#221). */
      expect(accountAction).toHaveBeenCalledWith(
        OWNER.userId,
        "usr_admin",
        expect.objectContaining({ ip: expect.any(String) }),
      );
    });

    test("a refusal no button leads to gets the 403 page", async () => {
      setAccountResult({ ok: false, reason: "role_not_allowed" });
      const response = await postWithSession(
        "/dashboard/users/usr_x/deactivate",
        seedSession(),
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("Only the owner of this instance");
    });

    test("a wrong transfer password is an error flash and never echoes the password", async () => {
      setAccountResult({ ok: false, reason: "wrong_password" });
      const response = await postWithSession(
        "/dashboard/users/usr_admin/transfer",
        seedSession(),
        { password: "hunter2-not-it" },
      );
      expect(response.status).toBe(302);
      expect(flashOfResponse(response)).toEqual({
        message: "Wrong password: ownership was not transferred.",
        type: "error",
      });
      expect(response.headers.get("location")).not.toContain("hunter2");
      const call = accountAction.mock.calls.at(-1);
      expect(call?.slice(0, 3)).toEqual([OWNER.userId, "usr_admin", "hunter2-not-it"]);
      /** The route hands the service the transfer budget (#218). */
      expect(typeof call?.[3]?.take).toBe("function");
    });

    test("an exhausted transfer budget is an error flash", async () => {
      setAccountResult({ ok: false, reason: "rate_limited" });
      const response = await postWithSession(
        "/dashboard/users/usr_admin/transfer",
        seedSession(),
        { password: "x" },
      );
      expect(response.status).toBe(302);
      expect(flashOfResponse(response)).toEqual({
        message: "Too many failed attempts, try again later.",
        type: "error",
      });
    });

    test("a removal without the right confirmation is an error flash", async () => {
      setAccountResult({ ok: false, reason: "confirm_mismatch" });
      const response = await postWithSession(
        "/dashboard/users/usr_member/remove",
        seedSession(),
        { confirm: "nope" },
      );
      expect(response.status).toBe(302);
      expect(flashOfResponse(response)?.message).toContain(
        "Type the account's email address exactly",
      );
    });
  });
});
