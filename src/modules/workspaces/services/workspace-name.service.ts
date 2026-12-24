import { randomBytes } from "crypto";
import { inviteNameProblem } from "../../users/services/invite-policy.service.ts";

/**
 * Names and slugs of workspaces (#534). Pure: no database, no config.
 *
 * The name is what people see and can change. The slug is a stable,
 * URL-safe handle made once from the first name; nothing shows it yet.
 */

/** Longest slug made from a name: leaves room for the suffix under the column's 63. */
const SLUG_BASE_MAX = 50;

/**
 * The name as it is stored, or `null` when it is not acceptable: one line
 * without extra spaces, in one Unicode form (so two names that look the
 * same compare equal), then the rules of a person's name: 1 to 100
 * characters, no control or invisible formatting characters.
 */
export function normalizeWorkspaceName(input: string): string | null {
  const name = input.normalize("NFC").replace(/\s+/g, " ").trim();
  return inviteNameProblem(name) === null ? name : null;
}

/** A slug candidate from a name: `Équipe Produit!` gives `equipe-produit`; may be empty. */
export function slugFromName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_BASE_MAX)
    .replace(/^-+|-+$/g, "");
}

/** `base` with a random suffix, for a name whose slug is taken or empty. */
export function uniqueSlug(base: string): string {
  return `${base || "workspace"}-${randomBytes(4).toString("hex")}`;
}
