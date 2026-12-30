import { simpleParser, type ParsedMail, type SimpleParserOptions } from "mailparser";
import { logger } from "../../../utils/logger.ts";

/**
 * Most HTML, and most text, of one message that is converted into the other
 * (#587), in characters and over all its parts. The conversions take far more
 * memory than their input. Gmail already cuts a message at 102 KB of HTML.
 */
export const MAX_CONVERTED_LENGTH = 1_000_000;

/**
 * Parses a received message with a bounded cost, whatever is in it.
 *
 * A small message is parsed as always. For a larger one a first pass without
 * any conversion tells how much HTML and text there is, attachments aside:
 *
 * - more HTML than the limit is kept as it is, but not converted to text, so
 *   `text` only has the message's own text parts;
 * - more text than the limit is not added to the HTML. Without HTML nobody
 *   uses that conversion, so it is left out as well.
 */
export async function parseMessage(
  raw: Buffer,
  options: SimpleParserOptions = {},
): Promise<ParsedMail> {
  if (raw.length <= MAX_CONVERTED_LENGTH) return simpleParser(raw, options);

  const { html, text } = await simpleParser(raw, {
    skipHtmlToText: true,
    skipTextToHtml: true,
    keepCidLinks: true,
  });
  const htmlLength = html ? html.length : 0;
  const textLength = text?.length ?? 0;
  const skipHtmlToText = htmlLength > MAX_CONVERTED_LENGTH;
  if (skipHtmlToText) {
    logger.warn("HTML of a message not converted to text: it is too long", {
      bytes: raw.length,
      htmlLength,
    });
  }
  return simpleParser(raw, {
    ...options,
    skipHtmlToText,
    skipTextToHtml: htmlLength === 0 || textLength > MAX_CONVERTED_LENGTH,
  });
}
