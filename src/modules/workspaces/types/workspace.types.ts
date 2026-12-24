import type { WorkspaceLimits } from "./workspace-limits.types.ts";
import type { WorkspaceSending } from "./workspace-sending.types.ts";

/**
 * The workspace every existing row belongs to after migration `0049`
 * (#514). A fixed id rather than a random `ws_` one so the migration and
 * the `workspace_id` column defaults can name it; nothing else treats it
 * specially. Part 2 (#515) drops the column defaults.
 */
export const DEFAULT_WORKSPACE_ID = "ws_default";

/** `active` workspaces work normally; `suspended` ones are refused sending (#558). */
export const WORKSPACE_STATUSES = ["active", "suspended"] as const;

/** A member's role inside one workspace (#508), the only place roles live (#532). */
export const WORKSPACE_ROLES = ["owner", "admin", "member"] as const;

/** A workspace an account belongs to, as the sidebar's switcher lists it (#534). */
export interface WorkspaceChoice {
  id: string;
  name: string;
  /** Whether it is refused sending (#558). */
  suspended: boolean;
}

/** One workspace on the instance owner's Workspaces page (#534): counts, never its emails or addresses. */
export interface WorkspaceSummary extends WorkspaceChoice {
  createdAt: Date;
  /** When it was last suspended or reactivated (#558); null when it never was. */
  statusChangedAt: Date | null;
  /** How many accounts belong to it, deactivated ones included. */
  members: number;
  /** Whether the viewer is one of them: only then can it be opened. */
  isMember: boolean;
  /** What the instance owner limits it to (#559). */
  limits: WorkspaceLimits;
  /** What it sent, and its bounces and complaints (#560). */
  sending: WorkspaceSending;
}

/**
 * Why an action on a workspace was refused (#534, #558, #559):
 *
 * - `not_instance_owner`: the acting account no longer owns the instance
 *   (a request that raced a transfer).
 * - `invalid_name`: empty, over 100 characters, or with control or
 *   invisible characters.
 * - `name_taken`: another workspace has that name, whatever the case.
 * - `not_found`: no such workspace.
 * - `unchanged`: it already has exactly that name.
 * - `default_workspace`: the default workspace is never suspended.
 * - `status_unchanged`: it is already suspended, or already active.
 * - `invalid_limits`: a limit is not a whole number in its range.
 * - `limits_unchanged`: it already has exactly those limits.
 */
export type WorkspaceRefusal =
  | "not_instance_owner"
  | "invalid_name"
  | "name_taken"
  | "not_found"
  | "unchanged"
  | "default_workspace"
  | "status_unchanged"
  | "invalid_limits"
  | "limits_unchanged";

/** Outcome of an action on a workspace (#534, #558); the service has already logged it. */
export type WorkspaceActionResult =
  { ok: true; workspaceId: string } | { ok: false; reason: WorkspaceRefusal };
