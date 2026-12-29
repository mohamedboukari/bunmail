import {
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { generateId } from "../../../utils/id.ts";
import { users } from "../../users/models/user.schema.ts";
import {
  hashToken,
  isWellFormedToken,
  mintToken,
} from "../../users/services/token.service.ts";
import { workspaceMembers } from "../../workspaces/models/workspace.schema.ts";
import { mailboxSetupLinks as links } from "../models/mailbox-setup-link.schema.ts";
import type { SetupLinkInfo, SetupLinkState } from "../types/mailbox.types.ts";

/**
 * The stored side of setup links (#574): making, finding, claiming and
 * spending them. Talks to the database only; `mailbox-admin.service.ts` and
 * `mailbox-setup.service.ts` do the rest. Every time comes from the
 * database clock, so replicas agree.
 */

/** How long a link works. */
const LINK_HOURS = 48;

/**
 * How long one confirmation may hold a link, in seconds: longer than its
 * requests to the mailbox server can take together, so a live one is never
 * overtaken.
 */
export const CLAIM_LEASE_SEC = 180;

/** How long after use the setup file can still be made from the page. */
const FILE_MINUTES = 60;

/** Ended links are kept this long, for the mailbox's page. */
const KEEP_DAYS = 30;

/** A link that a visitor may use. */
export interface LiveSetupLink {
  id: string;
  workspaceId: string;
  mailboxId: number;
  address: string;
}

/** A link held by one confirmation, with what an earlier one left behind. */
export interface ClaimedSetupLink extends LiveSetupLink {
  claimId: string;
  attempt: { name: string; afterDeviceId: number } | null;
}

const LIVE_COLUMNS = {
  id: links.id,
  workspaceId: links.workspaceId,
  mailboxId: links.mailboxId,
  address: links.address,
};

/**
 * Whether the link's maker is still an active admin or owner of its
 * workspace. Whoever has a link can open the mailbox, so a removed admin
 * must not keep a way in.
 */
function makerIsAdmin(): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, links.workspaceId),
          eq(workspaceMembers.userId, links.createdBy),
          inArray(workspaceMembers.role, ["owner", "admin"]),
          isNull(users.disabledAt),
        ),
      ),
  );
}

/** Not used and not withdrawn; may be expired. */
function open(): SQL | undefined {
  return and(isNull(links.usedAt), isNull(links.revokedAt));
}

/** Usable now. */
function live(): SQL | undefined {
  return and(open(), gt(links.expiresAt, sql`now()`), makerIsAdmin());
}

function ofMailbox(workspaceId: string, mailboxId: number): SQL | undefined {
  return and(eq(links.workspaceId, workspaceId), eq(links.mailboxId, mailboxId));
}

/**
 * Makes a link for a mailbox and ends the one still waiting. The lock makes
 * two admins at the same moment take turns: the later link is the one that
 * works.
 */
export async function insertSetupLink(input: {
  workspaceId: string;
  mailboxId: number;
  address: string;
  createdBy: string | null;
}): Promise<{ token: string; expiresAt: Date; replaced: boolean }> {
  const { token, hash } = mintToken();
  const lock = `bunmail:mailbox-setup:${input.workspaceId}:${input.mailboxId}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lock}))`);
    const ended = await tx
      .update(links)
      .set({ revokedAt: sql`now()` })
      .where(and(ofMailbox(input.workspaceId, input.mailboxId), open()))
      .returning({ waiting: sql<boolean>`${links.expiresAt} > now()` });
    const [made] = await tx
      .insert(links)
      .values({
        id: generateId("msl"),
        ...input,
        tokenHash: hash,
        /** `clock_timestamp()`: after waiting for the lock, `now()` is in the past. */
        createdAt: sql`clock_timestamp()`,
        expiresAt: sql`clock_timestamp() + make_interval(hours => ${LINK_HOURS}::int)`,
      })
      .returning({ expiresAt: links.expiresAt });
    if (!made) throw new Error("The setup link was not stored");
    return {
      token,
      expiresAt: made.expiresAt,
      replaced: ended.some(({ waiting }) => waiting),
    };
  });
}

/** Ends the waiting link of a mailbox. Returns whether there was one. */
export async function endSetupLink(
  workspaceId: string,
  mailboxId: number,
): Promise<boolean> {
  const ended = await db
    .update(links)
    .set({ revokedAt: sql`now()` })
    .where(and(ofMailbox(workspaceId, mailboxId), open()))
    .returning({ waiting: sql<boolean>`${links.expiresAt} > now()` });
  return ended.some(({ waiting }) => waiting);
}

/** The latest link of a mailbox, `null` without one. */
export async function latestSetupLink(
  workspaceId: string,
  mailboxId: number,
): Promise<SetupLinkInfo | null> {
  const [row] = await db
    .select({
      address: links.address,
      createdAt: links.createdAt,
      expiresAt: links.expiresAt,
      usedAt: links.usedAt,
      revokedAt: links.revokedAt,
      deviceName: links.deviceName,
      expired: sql<boolean>`${links.expiresAt} <= now()`,
      makerIsAdmin: sql<boolean>`${makerIsAdmin()}`,
    })
    .from(links)
    .where(ofMailbox(workspaceId, mailboxId))
    .orderBy(desc(links.createdAt))
    .limit(1);
  if (!row) return null;
  const state = (): SetupLinkState => {
    if (row.usedAt) return "used";
    if (row.revokedAt) return "ended";
    if (row.expired) return "expired";
    return row.makerIsAdmin ? "waiting" : "ended";
  };
  const { address, createdAt, expiresAt, usedAt, deviceName } = row;
  return { state: state(), address, createdAt, expiresAt, usedAt, deviceName };
}

/** The usable link of `token` in `workspaceId`. Reading it does not use it up. */
export async function findSetupLink(
  token: string,
  workspaceId: string,
): Promise<LiveSetupLink | null> {
  if (!isWellFormedToken(token)) return null;
  const [link] = await db
    .select(LIVE_COLUMNS)
    .from(links)
    .where(
      and(
        eq(links.tokenHash, hashToken(token)),
        eq(links.workspaceId, workspaceId),
        live(),
      ),
    )
    .limit(1);
  return link ?? null;
}

/** Takes the link for one confirmation; `null` when another holds it or it just ended. */
export async function claimSetupLink(id: string): Promise<ClaimedSetupLink | null> {
  const claimId = crypto.randomUUID();
  const [row] = await db
    .update(links)
    .set({ claimId, claimedAt: sql`now()` })
    .where(
      and(
        eq(links.id, id),
        live(),
        or(
          isNull(links.claimedAt),
          lt(
            links.claimedAt,
            sql`now() - make_interval(secs => ${CLAIM_LEASE_SEC}::int)`,
          ),
        ),
      ),
    )
    .returning({
      ...LIVE_COLUMNS,
      attemptName: links.attemptName,
      attemptAfterDeviceId: links.attemptAfterDeviceId,
    });
  if (!row) return null;
  const { attemptName, attemptAfterDeviceId, ...link } = row;
  const attempt =
    attemptName === null || attemptAfterDeviceId === null
      ? null
      : { name: attemptName, afterDeviceId: attemptAfterDeviceId };
  return { ...link, claimId, attempt };
}

/** The link, only while this claim holds it. */
function heldBy(link: ClaimedSetupLink): SQL | undefined {
  return and(eq(links.id, link.id), eq(links.claimId, link.claimId));
}

/** Notes the device about to be asked for. Returns false when the link ended meanwhile. */
export async function noteAttempt(
  link: ClaimedSetupLink,
  name: string,
  afterDeviceId: number,
): Promise<boolean> {
  const noted = await db
    .update(links)
    .set({ attemptName: name, attemptAfterDeviceId: afterDeviceId })
    .where(and(heldBy(link), open()))
    .returning({ id: links.id });
  return noted.length > 0;
}

/**
 * Gives the link back unused. `deviceMayExist` keeps the note of the
 * device, so the next confirmation removes it.
 */
export async function releaseSetupLink(
  link: ClaimedSetupLink,
  deviceMayExist: boolean,
): Promise<void> {
  await db
    .update(links)
    .set({
      claimId: null,
      claimedAt: null,
      ...(!deviceMayExist && { attemptName: null, attemptAfterDeviceId: null }),
    })
    .where(heldBy(link));
}

/** Spends the link. Returns false when it was withdrawn while the device was made. */
export async function spendSetupLink(
  link: ClaimedSetupLink,
  deviceName: string,
): Promise<boolean> {
  const spent = await db
    .update(links)
    .set({
      usedAt: sql`now()`,
      deviceName,
      claimId: null,
      claimedAt: null,
      attemptName: null,
      attemptAfterDeviceId: null,
    })
    .where(and(heldBy(link), open()))
    .returning({ id: links.id });
  return spent.length > 0;
}

/** The link of `token` when it was used within the last hour, for the setup file. */
export async function findJustUsedLink(
  token: string,
  workspaceId: string,
): Promise<{ id: string; address: string } | null> {
  if (!isWellFormedToken(token)) return null;
  const [link] = await db
    .select({ id: links.id, address: links.address })
    .from(links)
    .where(
      and(
        eq(links.tokenHash, hashToken(token)),
        eq(links.workspaceId, workspaceId),
        gt(links.usedAt, sql`now() - make_interval(mins => ${FILE_MINUTES}::int)`),
      ),
    )
    .limit(1);
  return link ?? null;
}

/** Deletes links whose time ended over 30 days ago. Returns how many. */
export async function purgeOldSetupLinks(): Promise<number> {
  const deleted = await db
    .delete(links)
    .where(lt(links.expiresAt, sql`now() - make_interval(days => ${KEEP_DAYS}::int)`))
    .returning({ id: links.id });
  return deleted.length;
}
