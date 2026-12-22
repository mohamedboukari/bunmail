import { describe, test, expect } from "bun:test";
import {
  allowedMemberActions,
  memberActionRefusal,
  type MemberParty,
} from "../../src/modules/workspaces/services/member-policy.service.ts";
import type { UserRole } from "../../src/modules/users/types/user.types.ts";

/**
 * Rules for the members of a workspace (#533). Pure, so the whole matrix
 * runs here; `workspace-members.integration.test.ts` proves the service
 * applies it to the live rows, and keeps an active owner.
 */

const DEFAULT = "ws_default";
const OTHER = "ws_other";

function party(
  role: UserRole,
  opts: { id?: string; disabled?: boolean; isInstanceOwner?: boolean } = {},
): MemberParty {
  return {
    id: opts.id ?? `usr_${role}`,
    role,
    disabled: opts.disabled ?? false,
    isInstanceOwner: opts.isInstanceOwner ?? false,
  };
}

const owner = party("owner");
const admin = party("admin");
const member = party("member");
const owner2 = party("owner", { id: "usr_owner2" });
const admin2 = party("admin", { id: "usr_admin2" });
const member2 = party("member", { id: "usr_member2" });
const instanceOwner = party("owner", { id: "usr_instance", isInstanceOwner: true });

describe("memberActionRefusal (#533)", () => {
  test("only an owner changes roles, another owner's included", () => {
    for (const action of ["change_role", "make_owner"] as const) {
      for (const actor of [admin, member]) {
        for (const target of [owner2, admin2, member2]) {
          expect(memberActionRefusal(action, OTHER, actor, target)).toBe(
            "role_not_allowed",
          );
        }
      }
    }
    for (const target of [owner2, admin, member]) {
      expect(memberActionRefusal("change_role", OTHER, owner, target)).toBeNull();
    }
    expect(memberActionRefusal("make_owner", OTHER, owner, admin)).toBeNull();
    expect(memberActionRefusal("make_owner", OTHER, owner, owner2)).toBe("unchanged");
  });

  test("a deactivated account cannot be made an owner", () => {
    const disabled = party("admin", { disabled: true });
    expect(memberActionRefusal("make_owner", OTHER, owner, disabled)).toBe(
      "account_disabled",
    );
    expect(memberActionRefusal("remove", OTHER, owner, disabled)).toBeNull();
  });

  test("removal: an owner anyone, an admin members only, a member nobody", () => {
    for (const target of [owner2, admin, member]) {
      expect(memberActionRefusal("remove", OTHER, owner, target)).toBeNull();
    }
    expect(memberActionRefusal("remove", OTHER, admin, member)).toBeNull();
    expect(memberActionRefusal("remove", OTHER, admin, admin2)).toBe("role_not_allowed");
    expect(memberActionRefusal("remove", OTHER, admin, owner)).toBe("role_not_allowed");
    expect(memberActionRefusal("remove", OTHER, member, member2)).toBe(
      "role_not_allowed",
    );
  });

  test("nobody acts on themselves; they leave, and nobody leaves for them", () => {
    for (const actor of [owner, admin, member]) {
      for (const action of ["change_role", "make_owner", "remove"] as const) {
        expect(memberActionRefusal(action, OTHER, actor, actor)).toBe("self");
      }
      expect(memberActionRefusal("leave", OTHER, actor, actor)).toBeNull();
    }
    expect(memberActionRefusal("leave", OTHER, owner, member)).toBe("self");
  });

  test("the instance owner always owns the default workspace, and only that one", () => {
    for (const action of ["change_role", "remove"] as const) {
      expect(memberActionRefusal(action, DEFAULT, owner, instanceOwner)).toBe(
        "instance_owner",
      );
      expect(memberActionRefusal(action, OTHER, owner, instanceOwner)).toBeNull();
    }
    expect(memberActionRefusal("leave", DEFAULT, instanceOwner, instanceOwner)).toBe(
      "instance_owner",
    );
    expect(memberActionRefusal("leave", OTHER, instanceOwner, instanceOwner)).toBeNull();
    /** An admin learns only that its role does not allow it. */
    expect(memberActionRefusal("remove", DEFAULT, admin, instanceOwner)).toBe(
      "role_not_allowed",
    );
  });
});

describe("allowedMemberActions (#533)", () => {
  test("the buttons of each row", () => {
    expect(allowedMemberActions(OTHER, owner, member)).toEqual([
      "change_role",
      "make_owner",
      "remove",
    ]);
    expect(allowedMemberActions(OTHER, owner, owner2)).toEqual(["change_role", "remove"]);
    expect(allowedMemberActions(OTHER, admin, member)).toEqual(["remove"]);
    expect(allowedMemberActions(OTHER, admin, admin2)).toEqual([]);
    expect(allowedMemberActions(DEFAULT, owner, instanceOwner)).toEqual([]);
    expect(allowedMemberActions(OTHER, owner, owner)).toEqual([]);
  });
});
