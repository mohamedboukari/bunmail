import { describe, test, expect } from "bun:test";
import {
  accountActionRefusal,
  allowedAccountActions,
  removalConfirmed,
  type AccountParty,
} from "../../src/modules/users/services/user-admin-policy.service.ts";
import { getLogContext, runWithLogContext } from "../../src/utils/log-context.ts";
import {
  setViewerIsInstanceOwner,
  setViewerRole,
  viewerIsAdmin,
  viewerIsInstanceOwner,
} from "../../src/pages/viewer.ts";
import type { AccountAction } from "../../src/modules/users/types/user.types.ts";

/**
 * Account management rules (#218, #533): only the instance owner may
 * deactivate, reactivate, remove, reset the password of or hand the
 * instance to an account. Pure, so the whole matrix runs here; the
 * integration test proves the service applies it to the live rows.
 */

/** An active account holding `defaultRole` in the default workspace. */
function party(
  id: string,
  defaultRole: AccountParty["defaultRole"],
  opts: { disabled?: boolean; isInstanceOwner?: boolean } = {},
): AccountParty {
  return {
    id,
    defaultRole,
    disabled: opts.disabled ?? false,
    isInstanceOwner: opts.isInstanceOwner ?? false,
  };
}

const owner = party("usr_owner", "owner", { isInstanceOwner: true });
const coOwner = party("usr_co_owner", "owner");
const admin = party("usr_admin", "admin");
const member = party("usr_member", "member");
const elsewhere = party("usr_elsewhere", null);
const disabledAdmin = party("usr_admin2", "admin", { disabled: true });
const ACTIONS: AccountAction[] = [
  "deactivate",
  "reactivate",
  "remove",
  "transfer_ownership",
  "reset_password",
];

describe("accountActionRefusal (#218, #533)", () => {
  test("nobody but the instance owner acts on any account, whatever its role", () => {
    for (const actor of [coOwner, admin, member, elsewhere]) {
      for (const target of [owner, coOwner, admin, member, disabledAdmin]) {
        for (const action of ACTIONS) {
          expect(accountActionRefusal(action, actor, target)).toBe("role_not_allowed");
        }
      }
    }
  });

  test("the instance owner never acts on its own account", () => {
    for (const action of ACTIONS) {
      expect(accountActionRefusal(action, owner, owner)).toBe("self");
    }
  });

  test("it manages every other account, workspace owners and strangers included", () => {
    for (const target of [coOwner, admin, member, elsewhere]) {
      for (const action of ["deactivate", "remove", "reset_password"] as const) {
        expect(accountActionRefusal(action, owner, target)).toBeNull();
      }
    }
  });

  test("a deactivated account: reactivated or removed, no reset link, no second deactivation", () => {
    expect(accountActionRefusal("deactivate", owner, disabledAdmin)).toBe("unchanged");
    expect(accountActionRefusal("reactivate", owner, disabledAdmin)).toBeNull();
    expect(accountActionRefusal("reactivate", owner, admin)).toBe("unchanged");
    expect(accountActionRefusal("remove", owner, disabledAdmin)).toBeNull();
    expect(accountActionRefusal("reset_password", owner, disabledAdmin)).toBe(
      "account_disabled",
    );
  });

  test("the instance goes to an active admin or owner of the default workspace only", () => {
    expect(accountActionRefusal("transfer_ownership", owner, admin)).toBeNull();
    expect(accountActionRefusal("transfer_ownership", owner, coOwner)).toBeNull();
    for (const target of [member, elsewhere, disabledAdmin]) {
      expect(accountActionRefusal("transfer_ownership", owner, target)).toBe(
        "not_eligible",
      );
    }
  });
});

describe("allowedAccountActions (#218)", () => {
  test("the buttons of an active admin, a deactivated one, and one's own row", () => {
    expect(allowedAccountActions(owner, admin)).toEqual([
      "reset_password",
      "deactivate",
      "transfer_ownership",
      "remove",
    ]);
    expect(allowedAccountActions(owner, disabledAdmin)).toEqual(["reactivate", "remove"]);
    expect(allowedAccountActions(owner, owner)).toEqual([]);
    expect(allowedAccountActions(admin, member)).toEqual([]);
  });
});

describe("removalConfirmed (#218)", () => {
  test("matches the stored email trimmed and case-insensitively", () => {
    expect(removalConfirmed("  Ann@Example.COM ", "ann@example.com")).toBe(true);
    expect(removalConfirmed("ann@example.org", "ann@example.com")).toBe(false);
    expect(removalConfirmed("", "ann@example.com")).toBe(false);
  });
});

describe("viewer role holder (#218)", () => {
  test("unknown outside a request context: admin links hidden", () => {
    setViewerRole("owner");
    expect(viewerIsAdmin()).toBe(false);
  });

  test("set per context, never seen by another context", () => {
    runWithLogContext({ requestId: "req_a" }, () => {
      expect(viewerIsAdmin()).toBe(false);
      setViewerRole("admin");
      expect(viewerIsAdmin()).toBe(true);
    });
    runWithLogContext({ requestId: "req_b" }, () => {
      expect(viewerIsAdmin()).toBe(false);
      setViewerRole("member");
      expect(viewerIsAdmin()).toBe(false);
    });
  });

  test("the instance owner is told apart from an admin, per context (#533)", () => {
    setViewerIsInstanceOwner(true);
    expect(viewerIsInstanceOwner()).toBe(false);
    runWithLogContext({ requestId: "req_d" }, () => {
      setViewerRole("owner");
      expect(viewerIsInstanceOwner()).toBe(false);
      setViewerIsInstanceOwner(true);
      expect(viewerIsInstanceOwner()).toBe(true);
    });
  });

  test("never added to the log context fields", () => {
    runWithLogContext({ requestId: "req_c" }, () => {
      setViewerRole("owner");
      expect(viewerIsAdmin()).toBe(true);
      expect(Object.keys(getLogContext() ?? {})).toEqual(["requestId"]);
    });
  });
});
