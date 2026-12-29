import { t, type Context } from "elysia";
import { adminGuard, mailboxGuard } from "../guards.tsx";
import { MailboxDetailPage, MailboxesPage } from "../routes/mailboxes.tsx";
import { dashboardAudit } from "../lib/audit.ts";
import { FLASH_QUERY, flashUrl, toFlash } from "../lib/flash.ts";
import type { FlashCode } from "../lib/flash-codes.ts";
import { redirect, setNoStore } from "../lib/responses.ts";
import { revealOwnerOf } from "../lib/reveal-owner.ts";
import { consumeRevealSecret, stashRevealSecret } from "../reveal-store.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";
import { listDomainsInWorkspace } from "../../modules/domains/services/domain.service.ts";
import * as mailboxService from "../../modules/mailboxes/services/mailbox-admin.service.ts";
import { latestSetupLink } from "../../modules/mailboxes/services/mailbox-setup-link.service.ts";
import { isMailboxFailure } from "../../modules/mailboxes/services/mailbox-client.service.ts";
import type {
  MailboxChange,
  MailboxFailure,
  MailboxRefusal,
  MailboxResult,
} from "../../modules/mailboxes/types/mailbox.types.ts";

const LIST = "/dashboard/mailboxes";

/**
 * Seconds a change may take. Elysia closes a request that stays silent for
 * 30, and the mailbox server may need 40 to stop a sending key, after the
 * list was read first.
 */
const CHANGE_LIMIT_SEC = 70;

/** The banner of every way a change can end without being confirmed. */
const REASON_FLASH: Record<
  | MailboxRefusal
  | MailboxFailure
  | "domain_not_in_workspace"
  | "no_base_url"
  | "sending_not_ready",
  FlashCode
> = {
  mailbox_not_found: "mailbox_not_found",
  device_not_found: "mailbox_device_not_found",
  address_taken: "mailbox_address_taken",
  invalid_address: "mailbox_invalid_address",
  not_confirmed: "mailbox_not_confirmed",
  domain_not_in_workspace: "mailbox_domain_not_in_workspace",
  mailbox_disabled: "mailbox_setup_link_disabled",
  no_base_url: "mailbox_setup_link_no_base_url",
  sending_not_ready: "mailbox_setup_link_no_sending",
  /** Only a person with a setup link names a device. */
  device_name_taken: "mailbox_server_unexpected",
  invalid_device_name: "mailbox_server_unexpected",
  unreachable: "mailbox_server_unreachable",
  secret_refused: "mailbox_server_secret_refused",
  no_answer: "mailbox_server_no_answer",
  unexpected_answer: "mailbox_server_unexpected",
};

/** An id from the path, `null` when it is not one the server could have given. */
function parseId(raw: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/** Gives a change the time it may need. No server under `app.handle` (tests). */
function allowSlowChange(server: Context["server"], request: Request): void {
  server?.timeout(request, CHANGE_LIMIT_SEC);
}

/** 302 to `path` with the banner of a change. */
function answerChange(
  set: Context["set"],
  path: string,
  result: MailboxResult<MailboxChange>,
  success: FlashCode,
): string {
  if (!result.ok) {
    const gone = result.reason === "mailbox_not_found";
    return redirect(set, flashUrl(gone ? LIST : path, REASON_FLASH[result.reason]));
  }
  return redirect(
    set,
    flashUrl(
      path,
      result.data.sendingKeyPending ? "mailbox_sending_key_pending" : success,
    ),
  );
}

const MAILBOX_PARAMS = t.Object({ id: t.String({ maxLength: 32 }) });
const DEVICE_PARAMS = t.Object({
  id: t.String({ maxLength: 32 }),
  deviceId: t.String({ maxLength: 32 }),
});

/**
 * Mailboxes pages (#574): the users of the configured bunmail-mailbox
 * server and their devices. Admins and owners of its one workspace; for
 * everyone else the pages do not exist (`mailboxGuard`).
 */
export function mailboxPages(app: GuardedDashboard) {
  return (
    app
      /**
       * GET /dashboard/mailboxes
       * Every mailbox, and the form to add one. 503 with the reason when the
       * mailbox server gives no answer.
       */
      .get(
        "/mailboxes",
        async ({ query, auth, set }) => {
          const [mailboxes, domains] = await Promise.all([
            mailboxService.listMailboxes(auth.workspaceId),
            listDomainsInWorkspace(auth.workspaceId),
          ]);
          if (!mailboxes.ok) set.status = 503;
          return (
            <MailboxesPage
              mailboxes={mailboxes}
              domains={domains.map(({ name }) => name).toSorted()}
              flash={toFlash(query.flash, query.flashN)}
            />
          );
        },
        { beforeHandle: [adminGuard, mailboxGuard], query: t.Object(FLASH_QUERY) },
      )

      /**
       * POST /dashboard/mailboxes
       * Adds a mailbox. Its address must be on a domain of the workspace.
       */
      .post(
        "/mailboxes",
        async ({ body, set, auth, request, server }) => {
          allowSlowChange(server, request);
          const result = await mailboxService.addMailbox(
            dashboardAudit(auth, request, server),
            body.address,
          );
          if (!result.ok)
            return redirect(set, flashUrl(LIST, REASON_FLASH[result.reason]));
          return redirect(set, flashUrl(`${LIST}/${result.data.id}`, "mailbox_created"));
        },
        {
          beforeHandle: [adminGuard, mailboxGuard],
          body: t.Object({ address: t.String({ maxLength: 320 }) }),
        },
      )

      /**
       * GET /dashboard/mailboxes/:id
       * One mailbox: its devices, its setup link, and what can be done with
       * it. Right after a link was made, the link itself, once.
       */
      .get(
        "/mailboxes/:id",
        async ({ params, query, auth, set }) => {
          setNoStore(set);
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          const [details, setupLink] = await Promise.all([
            mailboxService.getMailbox(auth.workspaceId, id),
            latestSetupLink(auth.workspaceId, id),
          ]);
          if (!details.ok && !isMailboxFailure(details.reason)) {
            return redirect(set, flashUrl(LIST, REASON_FLASH[details.reason]));
          }
          if (!details.ok) set.status = 503;
          const revealedLink = await consumeRevealSecret(
            query.reveal,
            "mailbox_setup_link",
            revealOwnerOf(auth),
          );
          return (
            <MailboxDetailPage
              mailboxId={id}
              details={details}
              setupLink={setupLink}
              revealedLink={revealedLink}
              flash={toFlash(query.flash, query.flashN)}
            />
          );
        },
        {
          beforeHandle: [adminGuard, mailboxGuard],
          params: MAILBOX_PARAMS,
          query: t.Object({ ...FLASH_QUERY, reveal: t.Optional(t.String()) }),
        },
      )

      /**
       * POST /dashboard/mailboxes/:id/disable
       * No login and no sending; the mail stays and new mail is stored.
       */
      .post(
        "/mailboxes/:id/disable",
        async ({ params, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          allowSlowChange(server, request);
          const audit = dashboardAudit(auth, request, server);
          const result = await mailboxService.disableMailbox(audit, id);
          return answerChange(set, `${LIST}/${id}`, result, "mailbox_disabled");
        },
        { beforeHandle: [adminGuard, mailboxGuard], params: MAILBOX_PARAMS },
      )

      /** POST /dashboard/mailboxes/:id/enable: its devices may log in again. */
      .post(
        "/mailboxes/:id/enable",
        async ({ params, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          allowSlowChange(server, request);
          const audit = dashboardAudit(auth, request, server);
          const result = await mailboxService.enableMailbox(audit, id);
          return answerChange(set, `${LIST}/${id}`, result, "mailbox_enabled");
        },
        { beforeHandle: [adminGuard, mailboxGuard], params: MAILBOX_PARAMS },
      )

      /**
       * POST /dashboard/mailboxes/:id/delete
       * Deletes the mailbox and all its mail, confirmed by typing its address.
       */
      .post(
        "/mailboxes/:id/delete",
        async ({ params, body, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          allowSlowChange(server, request);
          const audit = dashboardAudit(auth, request, server);
          const result = await mailboxService.deleteMailbox(audit, id, body.confirm);
          /** Its own page is gone once it is deleted. */
          const next = result.ok ? LIST : `${LIST}/${id}`;
          return answerChange(set, next, result, "mailbox_deleted");
        },
        {
          beforeHandle: [adminGuard, mailboxGuard],
          params: MAILBOX_PARAMS,
          body: t.Object({ confirm: t.String({ maxLength: 320 }) }),
        },
      )

      /**
       * POST /dashboard/mailboxes/:id/setup-link
       * Makes a link with which the person adds a device, and shows it once.
       * It replaces the one still waiting.
       */
      .post(
        "/mailboxes/:id/setup-link",
        async ({ params, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          const audit = dashboardAudit(auth, request, server);
          const result = await mailboxService.createSetupLink(audit, id);
          if (!result.ok) {
            const next = result.reason === "mailbox_not_found" ? LIST : `${LIST}/${id}`;
            return redirect(set, flashUrl(next, REASON_FLASH[result.reason]));
          }
          const reveal = await stashRevealSecret(
            result.url,
            "mailbox_setup_link",
            revealOwnerOf(auth),
          );
          const next = flashUrl(`${LIST}/${id}`, "mailbox_setup_link_created");
          return redirect(set, `${next}&reveal=${reveal}`);
        },
        { beforeHandle: [adminGuard, mailboxGuard], params: MAILBOX_PARAMS },
      )

      /** POST /dashboard/mailboxes/:id/setup-link/revoke: the waiting link stops working. */
      .post(
        "/mailboxes/:id/setup-link/revoke",
        async ({ params, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          const audit = dashboardAudit(auth, request, server);
          const ended = await mailboxService.revokeSetupLink(audit, id);
          return redirect(
            set,
            flashUrl(
              `${LIST}/${id}`,
              ended ? "mailbox_setup_link_revoked" : "mailbox_setup_link_gone",
            ),
          );
        },
        { beforeHandle: [adminGuard, mailboxGuard], params: MAILBOX_PARAMS },
      )

      /** POST /dashboard/mailboxes/:id/devices/:deviceId/revoke: cuts off one device. */
      .post(
        "/mailboxes/:id/devices/:deviceId/revoke",
        async ({ params, set, auth, request, server }) => {
          const id = parseId(params.id);
          if (id === null) return redirect(set, flashUrl(LIST, "mailbox_not_found"));
          const deviceId = parseId(params.deviceId);
          if (deviceId === null) {
            return redirect(set, flashUrl(`${LIST}/${id}`, "mailbox_device_not_found"));
          }
          allowSlowChange(server, request);
          const audit = dashboardAudit(auth, request, server);
          const result = await mailboxService.revokeDevice(audit, id, deviceId);
          return answerChange(set, `${LIST}/${id}`, result, "mailbox_device_revoked");
        },
        { beforeHandle: [adminGuard, mailboxGuard], params: DEVICE_PARAMS },
      )
  );
}
