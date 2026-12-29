import { Elysia, t } from "elysia";
import { logger } from "../utils/logger.ts";
import { PAGE_CSP } from "../middleware/security-headers.ts";
import type { RateLimitOptions } from "../middleware/rate-limit-core.ts";
import { requestAuditClient } from "../modules/audit/services/audit-context.service.ts";
import * as setupService from "../modules/mailboxes/services/mailbox-setup.service.ts";
import { CLAIM_LEASE_SEC } from "../modules/mailboxes/services/mailbox-setup-link.service.ts";
import type { SetupRefusal } from "../modules/mailboxes/types/mailbox.types.ts";
import { publicRateLimiter } from "./lib/public-rate-limit.ts";
import { expectedOriginLabel, isSameOrigin } from "./lib/same-origin.ts";
import {
  MailboxSetupDonePage,
  MailboxSetupInvalidPage,
  MailboxSetupPage,
  MailboxSetupTooManyPage,
} from "./routes/mailbox-setup.tsx";

/**
 * The public pages behind a mailbox setup link (#574). No account: the
 * token in the link is the credential.
 *
 * - `GET /mailbox-setup?token=` only shows a form. Chat apps and mail
 *   scanners open links, so opening one never uses it up.
 * - `POST /mailbox-setup` makes the device and shows its passwords once.
 * - `POST /mailbox-setup/file` turns the passwords the page still holds
 *   into the setup file for Apple devices. They come from the page because
 *   BunMail does not keep them.
 *
 * All are limited per client IP, never cached, and keep the link out of
 * every `Referer`. An unknown, used, expired or ended link, and an
 * instance without a mailbox server, get the same 404 page.
 */

const PAGE = "/mailbox-setup";

/** Requests per client bucket per minute, all three routes together. */
const DEFAULT_LIMIT: RateLimitOptions = { max: 30, windowMs: 60_000 };

const TOKEN = t.String({ maxLength: 128 });
const PASSWORD = t.String({ minLength: 1, maxLength: 256 });

const HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  /** Not `no-referrer`: browsers would send `Origin: null` with the forms. */
  "referrer-policy": "strict-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "content-security-policy": PAGE_CSP,
};

async function page(
  content: string | Promise<string>,
  status = 200,
  extra: Record<string, string> = {},
): Promise<Response> {
  return new Response("<!doctype html>" + (await content), {
    status,
    headers: { ...HEADERS, "content-type": "text/html; charset=utf-8", ...extra },
  });
}

/** The status and the words of a refusal that leaves the link usable. */
const TRY_AGAIN: Record<Exclude<SetupRefusal, "invalid_link">, [number, string]> = {
  invalid_device_name: [
    422,
    "Use a name of 1 to 64 letters, digits, spaces or signs, for example: My iPhone.",
  ],
  device_name_taken: [
    409,
    "This mailbox already has a device with that name. Choose another name.",
  ],
  mailbox_disabled: [
    409,
    "This mailbox is disabled at the moment. Ask the person who sent you the link.",
  ],
  busy: [
    409,
    "This link is being used right now, perhaps in another window. If nothing happens there, try again in three minutes.",
  ],
  unavailable: [
    503,
    "The mail server could not finish this. Nothing was set up. Wait a minute and try again with the same link.",
  ],
};

/** Builds the plugin. Each instance has its own limiter, so a test can use a fresh one. */
export function mailboxSetupPlugin(limit: RateLimitOptions = DEFAULT_LIMIT) {
  const overLimit = publicRateLimiter("mailbox-setup", limit);
  const tooMany = (retryAfter: number): Promise<Response> =>
    page(MailboxSetupTooManyPage(), 429, { "retry-after": String(retryAfter) });
  const invalid = (step: string): Promise<Response> => {
    logger.warn("Mailbox setup link not valid", { step });
    return page(MailboxSetupInvalidPage(), 404);
  };

  /** The answer to a request over the limit or from another site, else `null`. */
  function refuseEarly(
    request: Request,
    socketIp: string | undefined,
  ): Promise<Response> | Response | null {
    const retryAfter = overLimit(request, socketIp);
    if (retryAfter !== null) return tooMany(retryAfter);
    if (request.method === "GET" || isSameOrigin(request)) return null;
    logger.warn("Mailbox setup POST rejected: cross-origin", {
      origin: request.headers.get("origin"),
      expected: expectedOriginLabel(),
    });
    return new Response("Forbidden: cross-origin request rejected", {
      status: 403,
      headers: HEADERS,
    });
  }

  return new Elysia({ name: "mailbox-setup" })
    .get(
      PAGE,
      async ({ query, request, server }) => {
        const refused = refuseEarly(request, server?.requestIP(request)?.address);
        if (refused) return refused;
        const token = query.token ?? "";
        const link = await setupService.openSetupLink(token);
        if (link === null) return invalid("open");
        return page(MailboxSetupPage({ token, address: link.address }));
      },
      { query: t.Object({ token: t.Optional(TOKEN) }), detail: { hide: true } },
    )
    .post(
      PAGE,
      async ({ body, request, server }) => {
        const socketIp = server?.requestIP(request)?.address;
        const refused = refuseEarly(request, socketIp);
        if (refused) return refused;
        /** Elysia closes a silent request after 30 s; the mailbox server may need longer. */
        server?.timeout(request, CLAIM_LEASE_SEC);
        const result = await setupService.confirmSetup(
          body.token,
          body.device,
          requestAuditClient(request, socketIp),
          request.signal,
        );
        if (result.ok) {
          return page(
            MailboxSetupDonePage({ token: body.token, settings: result.settings }),
          );
        }
        if (result.reason === "invalid_link") return invalid("confirm");
        const link = await setupService.openSetupLink(body.token);
        if (link === null) return invalid("confirm");
        const [status, error] = TRY_AGAIN[result.reason];
        return page(
          MailboxSetupPage({
            token: body.token,
            address: link.address,
            device: body.device,
            error,
          }),
          status,
        );
      },
      {
        body: t.Object({ token: TOKEN, device: t.String({ maxLength: 256 }) }),
        detail: { hide: true },
      },
    )
    .post(
      `${PAGE}/file`,
      async ({ body, request, server }) => {
        const refused = refuseEarly(request, server?.requestIP(request)?.address);
        if (refused) return refused;
        const file = await setupService.setupFileOf(body.token, {
          personName: body.name.trim(),
          incomingPassword: body.incoming,
          outgoingUserName: body.outgoingUser,
          outgoingPassword: body.outgoing,
        });
        if (file === null) return invalid("file");
        return new Response(file, {
          headers: {
            ...HEADERS,
            "content-type": "application/x-apple-aspen-config",
            "content-disposition": 'attachment; filename="mail.mobileconfig"',
          },
        });
      },
      {
        body: t.Object({
          token: TOKEN,
          name: t.String({ maxLength: 100 }),
          incoming: PASSWORD,
          outgoingUser: PASSWORD,
          outgoing: PASSWORD,
        }),
        detail: { hide: true },
      },
    );
}
