import { db } from "../../../db/index.ts";
import { domains } from "../models/domain.schema.ts";
import { domainNameIs } from "./domain.service.ts";

/**
 * The workspace that owns the domain `name` (#521), or `undefined` when it
 * is not registered. Names are unique on the instance, so there is at most
 * one. Received mail and DMARC reports are filed by it.
 */
export async function findWorkspaceOfDomain(name: string): Promise<string | undefined> {
  const [domain] = await db
    .select({ workspaceId: domains.workspaceId })
    .from(domains)
    .where(domainNameIs(name))
    .limit(1);
  return domain?.workspaceId;
}
