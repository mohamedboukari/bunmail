/**
 * Inbound lists never load the raw message (#504), on a real Postgres:
 * the list, cursor and trash queries and the trash / restore / delete
 * `RETURNING` rows carry every column but `raw_message` and
 * `raw_message_bytes`; the single-email read still has them.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import * as inboundService from "../../src/modules/inbound/services/inbound.service.ts";
import { truncateAll, db } from "./_helpers.ts";

/** A raw message big enough that loading it by accident would matter. */
const RAW = Buffer.alloc(256 * 1024, "a");

const RAW_KEYS = ["rawMessage", "rawMessageBytes"];

/** Fails when `row` carries either raw column. */
function expectNoRaw(row: object | undefined): void {
  expect(row).toBeDefined();
  for (const key of RAW_KEYS) expect(Object.keys(row ?? {})).not.toContain(key);
}

beforeEach(async () => {
  await truncateAll();
  await db.insert(inboundEmails).values([
    {
      workspaceId: "ws_default",
      id: "inb_live",
      fromAddress: "alice@example.org",
      toAddress: "inbox@example.com",
      subject: "live",
      rawMessageBytes: RAW,
    },
    {
      workspaceId: "ws_default",
      id: "inb_legacy",
      fromAddress: "alice@example.org",
      toAddress: "inbox@example.com",
      subject: "legacy",
      rawMessage: RAW.toString("utf-8"),
    },
  ]);
});

describe("inbound list columns (#504)", () => {
  test("the summary columns are every column except the two raw ones", () => {
    const all = Object.keys(getTableColumns(inboundEmails)).toSorted();
    const summary = Object.keys(inboundService.INBOUND_SUMMARY_COLUMNS).toSorted();
    expect(summary).toEqual(all.filter((key) => !RAW_KEYS.includes(key)));
  });

  test("the list and the cursor list leave the raw message out", async () => {
    const { data } = await inboundService.listInboundEmails({
      workspaceId: "ws_default",
      page: 1,
      limit: 10,
    });
    expect(data).toHaveLength(2);
    for (const row of data) expectNoRaw(row);

    const after = await inboundService.listInboundAfter({
      workspaceId: "ws_default",
      limit: 10,
      since: new Date(0),
    });
    expect(after.data).toHaveLength(2);
    for (const row of after.data) expectNoRaw(row);
  });

  test("trash, the trash list, restore and permanent delete leave it out", async () => {
    expectNoRaw(await inboundService.trashInboundEmail("inb_live", "ws_default"));

    const trash = await inboundService.listTrashedInboundEmails({
      workspaceId: "ws_default",
      page: 1,
      limit: 10,
    });
    expect(trash.data.map((r) => r.id)).toEqual(["inb_live"]);
    for (const row of trash.data) expectNoRaw(row);

    expectNoRaw(await inboundService.restoreInboundEmail("inb_live", "ws_default"));
    await inboundService.trashInboundEmail("inb_live", "ws_default");
    expectNoRaw(
      await inboundService.permanentDeleteInboundEmail("inb_live", "ws_default"),
    );
  });

  test("the single-email read still loads the raw message", async () => {
    const live = await inboundService.getInboundEmailById("inb_live", "ws_default");
    expect(live?.rawMessageBytes?.length).toBe(RAW.length);

    const legacy = await inboundService.getInboundEmailById("inb_legacy", "ws_default");
    expect(legacy?.rawMessage?.length).toBe(RAW.length);
  });
});
