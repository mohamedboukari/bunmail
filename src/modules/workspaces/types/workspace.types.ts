/**
 * The workspace every existing row belongs to after migration `0049`
 * (#514). A fixed id rather than a random `ws_` one so the migration and
 * the `workspace_id` column defaults can name it; nothing else treats it
 * specially. Part 2 (#515) drops the column defaults.
 */
export const DEFAULT_WORKSPACE_ID = "ws_default";

/** `active` workspaces work normally; `suspended` ones are refused sending (#517). */
export const WORKSPACE_STATUSES = ["active", "suspended"] as const;

/** A member's role inside one workspace (#508), the only place roles live (#532). */
export const WORKSPACE_ROLES = ["owner", "admin", "member"] as const;
