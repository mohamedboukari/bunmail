import { describe, expect, test } from "bun:test";
import {
  normalizeWorkspaceName,
  slugFromName,
  uniqueSlug,
} from "../../src/modules/workspaces/services/workspace-name.service.ts";
import { isFromAnotherWorkspace } from "../../src/pages/lib/page-workspace.tsx";

/** The database's own rule (`workspaces_slug_format_check`, varchar(63)). */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

describe("workspace names (#534)", () => {
  test.each([
    ["  Support   team ", "Support team"],
    ["Two\nlines", "Two lines"],
    /** Typed with a combining accent: stored in the one-character form. */
    ["Cafe\u0301", "Caf\u00e9"],
    ["日本", "日本"],
    ["x".repeat(100), "x".repeat(100)],
  ])("%j is stored as %j", (input, stored) => {
    expect(normalizeWorkspaceName(input)).toBe(stored);
  });

  test.each(["", "   ", "x".repeat(101), "a\u202eb", "a\u200bb", "a\u0000b"])(
    "%j is refused",
    (input) => {
      expect(normalizeWorkspaceName(input)).toBeNull();
    },
  );

  test.each([
    ["Équipe Produit!", "equipe-produit"],
    ["--A & B--", "a-b"],
    ["日本", ""],
    [`${"a".repeat(49)} b`, "a".repeat(49)],
  ])("the slug of %j is %j", (name, slug) => {
    expect(slugFromName(name)).toBe(slug);
  });

  test("a suffixed slug always fits the column", () => {
    for (const base of ["", "a", slugFromName("z".repeat(100))]) {
      expect(uniqueSlug(base)).toMatch(SLUG_RE);
    }
    expect(uniqueSlug("a")).not.toBe(uniqueSlug("a"));
  });
});

describe("a form from another workspace's page (#534)", () => {
  const from = (path: string, method = "POST"): boolean => {
    const url = new URL(path, "http://localhost");
    return isFromAnotherWorkspace(
      new Request(url.href, { method }),
      url.pathname,
      "ws_a",
    );
  };

  test("is told apart by the workspace it carries", () => {
    expect(from("/dashboard/invitations?ws=ws_b")).toBe(true);
    expect(from("/dashboard/invitations?ws=")).toBe(true);
    expect(from("/dashboard/members/leave?ws=ws_b")).toBe(true);
    expect(from("/dashboard/invitations?ws=ws_a")).toBe(false);
    /** No JavaScript: nothing to compare. */
    expect(from("/dashboard/invitations")).toBe(false);
    expect(from("/dashboard/invitations?ws=ws_b", "GET")).toBe(false);
  });

  test("does not matter for the switch and for one's own account", () => {
    expect(from("/dashboard/workspaces/switch?ws=ws_b")).toBe(false);
    expect(from("/dashboard/account/profile?ws=ws_b")).toBe(false);
    /** Only those two: a name that merely starts alike is checked. */
    expect(from("/dashboard/accounts?ws=ws_b")).toBe(true);
    expect(from("/dashboard/workspaces/switch-x?ws=ws_b")).toBe(true);
  });
});
