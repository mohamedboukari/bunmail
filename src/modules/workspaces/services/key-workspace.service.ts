import { sql, type SQL } from "drizzle-orm";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";

/**
 * The workspace of an API key, as a subquery (#520, #521). A key never
 * changes workspace, so whatever belongs to a key belongs to its workspace:
 * lookups compare against this in the same statement, and inserts of
 * key-owned rows (templates, suppressions, webhooks) use it as the value of
 * `workspace_id`. No extra round trip, and no caller can pass the wrong one.
 */
export function keyWorkspace(apiKeyId: string): SQL {
  return sql`(select ${apiKeys.workspaceId} from ${apiKeys} where ${apiKeys.id} = ${apiKeyId})`;
}
