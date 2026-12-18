import { describe, test, expect } from "bun:test";
import { normalizeEnvelopeRecipients } from "../../src/modules/inbound/services/envelope-recipients.ts";

/** The envelope recipients a received message is stored with (#506). */
describe("normalizeEnvelopeRecipients", () => {
  test("keeps every address, in the order the sending server gave them", () => {
    expect(
      normalizeEnvelopeRecipients([
        "hr@example.com",
        "contact@example.com",
        "bcc@example.com",
      ]),
    ).toEqual(["hr@example.com", "contact@example.com", "bcc@example.com"]);
  });

  test("lowercases and trims", () => {
    expect(normalizeEnvelopeRecipients([" Bob@Example.COM "])).toEqual([
      "bob@example.com",
    ]);
  });

  test("drops duplicates that differ only in case, keeping the first position", () => {
    expect(
      normalizeEnvelopeRecipients(["a@example.com", "b@example.com", "A@EXAMPLE.com"]),
    ).toEqual(["a@example.com", "b@example.com"]);
  });

  test("drops empty strings", () => {
    expect(normalizeEnvelopeRecipients(["", "  ", "a@example.com"])).toEqual([
      "a@example.com",
    ]);
  });

  test("an empty envelope stays empty", () => {
    expect(normalizeEnvelopeRecipients([])).toEqual([]);
  });
});
