import { BaseLayout } from "../layouts/base.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import type { FlashBanner } from "../lib/flash.ts";
import { isMailboxFailure } from "../../modules/mailboxes/services/mailbox-client.service.ts";
import type {
  Mailbox,
  MailboxDetails,
  MailboxDevice,
  MailboxFailure,
  MailboxRefusal,
  MailboxResult,
  SetupLinkInfo,
} from "../../modules/mailboxes/types/mailbox.types.ts";

const CARD =
  "bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg";
const TH_CLASS = "text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400";
const INPUT_CLASS =
  "flex-1 min-w-[240px] max-w-md px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm";
const PRIMARY_BUTTON =
  "px-4 py-2 rounded-lg bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors";
const PLAIN_BUTTON =
  "px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-700 text-sm font-medium hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors";
const DANGER_BUTTON =
  "px-4 py-2 rounded-lg border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-sm font-medium hover:bg-red-50 dark:hover:bg-red-950 transition-colors";

/** Why the page has nothing to show, in words for an admin. */
const NO_LIST: Record<MailboxFailure, string> = {
  unreachable:
    "The mailbox server cannot be reached. Check that it runs and that MAILBOX_API_URL is its address.",
  secret_refused:
    "The mailbox server refused BunMail's secret. MAILBOX_API_SECRET must be the same as its MANAGEMENT_API_SECRET. After several wrong tries it refuses everything for a minute.",
  no_answer: "The mailbox server did not answer in time. Try again in a moment.",
  unexpected_answer:
    "What answered is not the management API of a mailbox server, or it reported an error. Check MAILBOX_API_URL, that MANAGEMENT_API_SECRET is set there, and its log.",
};

/** The notice shown in place of the data. */
function ServerProblem({ reason }: { reason: MailboxRefusal | MailboxFailure }) {
  const text = isMailboxFailure(reason) ? NO_LIST[reason] : "Mailbox not found.";
  return (
    <div
      role="alert"
      class="bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800 rounded-lg px-4 py-3 text-sm"
    >
      <p class="font-medium mb-1">Mailboxes cannot be shown right now</p>
      <p safe>{text}</p>
      <p class="mt-1">
        Sending and receiving with BunMail itself does not depend on this server.
      </p>
    </div>
  );
}

/** A small green or grey label. */
function Badge({ good, label }: { good: boolean; label: string }) {
  const color = good
    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
    : "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400";
  return (
    <span
      class={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${color}`}
      safe
    >
      {label}
    </span>
  );
}

/** The form that adds a mailbox, or what is missing before one can be added. */
function AddMailbox({ domains }: { domains: string[] }) {
  if (domains.length === 0) {
    return (
      <p class="text-sm text-gray-600 dark:text-gray-300 mb-6">
        To add a mailbox, first add the domain of its address under{" "}
        <a href="/dashboard/domains" class="underline">
          Domains
        </a>
        .
      </p>
    );
  }
  return (
    <div class={`${CARD} p-4 mb-6`}>
      <form method="POST" action="/dashboard/mailboxes" class="flex flex-wrap gap-3">
        <input
          type="email"
          name="address"
          required
          maxlength="254"
          autocomplete="off"
          aria-label="Address of the new mailbox"
          placeholder="alice@example.com"
          class={INPUT_CLASS}
        />
        <button type="submit" class={PRIMARY_BUTTON}>
          Add mailbox
        </button>
      </form>
      <p class="text-xs text-gray-500 dark:text-gray-400 mt-2" safe>
        {`Mail to the address is stored from then on. Domains of this workspace: ${domains.join(", ")}.`}
      </p>
    </div>
  );
}

/** Props of the Mailboxes page. */
interface MailboxesPageProps {
  /** Every mailbox sorted by address, or why they cannot be shown. */
  mailboxes: MailboxResult<Mailbox[]>;
  /** The workspace's domains, which an address may use. */
  domains: string[];
  flash?: FlashBanner;
}

/**
 * Mailboxes page (#574): the users of the bunmail-mailbox server. Every
 * dynamic value is escaped.
 */
export function MailboxesPage({ mailboxes, domains, flash }: MailboxesPageProps) {
  return (
    <BaseLayout title="Mailboxes" activeNav="mailboxes">
      <h1 class="text-xl font-semibold mb-2">Mailboxes</h1>
      <p class="text-xs text-gray-500 dark:text-gray-400 mb-4">
        People who read and send mail with a mail app, on the mailbox server of this
        workspace. They have no BunMail account.
      </p>
      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}
      {mailboxes.ok ? (
        <>
          <AddMailbox domains={domains} />
          {mailboxes.data.length === 0 ? (
            <EmptyState message="No mailboxes yet." />
          ) : (
            <div class={`${CARD} overflow-hidden`}>
              <table class="w-full text-sm">
                <thead>
                  <tr class="border-b border-gray-200 dark:border-gray-800">
                    <th class={TH_CLASS}>Address</th>
                    <th class={TH_CLASS}>Status</th>
                    <th class={TH_CLASS}>Added</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                  {mailboxes.data.map((mailbox) => (
                    <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">
                      <td class="px-4 py-3">
                        <a
                          href={`/dashboard/mailboxes/${mailbox.id}`}
                          class="font-medium hover:underline"
                          safe
                        >
                          {mailbox.address}
                        </a>
                      </td>
                      <td class="px-4 py-3">
                        <Badge
                          good={mailbox.active}
                          label={mailbox.active ? "Active" : "Disabled"}
                        />
                      </td>
                      <td class="px-4 py-3 text-gray-500 dark:text-gray-400">
                        <TimeDisplay value={mailbox.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <ServerProblem reason={mailboxes.reason} />
      )}
    </BaseLayout>
  );
}

/** What a device can do now. */
function deviceState(device: MailboxDevice, active: boolean): string {
  if (device.revokedAt !== null) return "Revoked";
  if (!active) return "Mailbox disabled";
  return device.canSend ? "Receives and sends" : "Receives only";
}

/** One row of the devices table. */
function DeviceRow({ mailbox, device }: { mailbox: Mailbox; device: MailboxDevice }) {
  const live = device.revokedAt === null;
  return (
    <tr>
      <td class="px-4 py-3 font-medium" safe>
        {device.name}
      </td>
      <td class="px-4 py-3">
        <Badge
          good={live && mailbox.active && device.canSend}
          label={deviceState(device, mailbox.active)}
        />
      </td>
      <td class="px-4 py-3 text-gray-500 dark:text-gray-400">
        <TimeDisplay value={device.lastUsedAt} fallback="Never" />
      </td>
      <td class="px-4 py-3 text-gray-500 dark:text-gray-400">
        <TimeDisplay value={device.createdAt} />
      </td>
      <td class="px-4 py-3">
        {live && (
          <form
            method="POST"
            action={`/dashboard/mailboxes/${mailbox.id}/devices/${device.id}/revoke`}
          >
            <button
              type="submit"
              class="text-xs font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300"
              data-confirm="Revoke this device? Its mail app can no longer log in or send. This cannot be undone."
            >
              Revoke
            </button>
          </form>
        )}
      </td>
    </tr>
  );
}

/** What became of the latest link, in words. */
function SetupLinkStatus({ link }: { link: SetupLinkInfo }) {
  switch (link.state) {
    case "waiting":
      return (
        <p class="text-sm mb-3">
          A link is waiting to be used, until <TimeDisplay value={link.expiresAt} />.
        </p>
      );
    case "used":
      return (
        <p class="text-sm mb-3">
          The last link was used <TimeDisplay value={link.usedAt} /> for{" "}
          <span class="font-medium" safe>
            {link.deviceName ?? "a device"}
          </span>
          .
        </p>
      );
    case "expired":
      return (
        <p class="text-sm mb-3">
          The last link expired <TimeDisplay value={link.expiresAt} /> without being used.
        </p>
      );
    case "ended":
      return <p class="text-sm mb-3">The last link no longer works.</p>;
  }
}

/** Make, replace or revoke the link with which the person adds a device. */
function SetupLinkCard({
  mailboxId,
  link,
  canCreate,
}: {
  mailboxId: number;
  link: SetupLinkInfo | null;
  canCreate: boolean;
}) {
  const base = `/dashboard/mailboxes/${mailboxId}/setup-link`;
  const waiting = link?.state === "waiting";
  return (
    <div class={`${CARD} p-4 mb-4`}>
      <h2 class="text-sm font-semibold mb-1">Setup link</h2>
      <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">
        The person opens it on their phone or computer, names the device and gets the
        passwords, which are shown only there. A link adds one device and works for 48
        hours.
      </p>
      {link !== null && <SetupLinkStatus link={link} />}
      <div class="flex flex-wrap gap-3">
        {canCreate && (
          <form method="POST" action={base}>
            <button
              type="submit"
              class={PLAIN_BUTTON}
              data-confirm={
                waiting
                  ? "Make a new link? The one still waiting stops working."
                  : undefined
              }
            >
              {waiting ? "Replace setup link" : "Make setup link"}
            </button>
          </form>
        )}
        {waiting && (
          <form method="POST" action={`${base}/revoke`}>
            <button type="submit" class={DANGER_BUTTON}>
              Revoke setup link
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/** The link itself, once, right after it was made. */
function RevealedLink({ url }: { url: string }) {
  return (
    <div class="bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800 rounded-lg px-4 py-3 text-sm mb-4">
      <p class="font-medium mb-1">
        Copy this link now and send it to the person. It won't be shown again:
      </p>
      <code
        class="block bg-amber-100 dark:bg-amber-900 px-3 py-2 rounded font-mono text-xs break-all select-all"
        safe
      >
        {url}
      </code>
      <p class="text-xs mt-2">
        Whoever opens it first can read and send this mailbox's mail, so send it
        privately. Do not use it yourself to check it: it works once.
      </p>
    </div>
  );
}

/** Disable, enable and delete. */
function MailboxActions({ mailbox }: { mailbox: Mailbox }) {
  const base = `/dashboard/mailboxes/${mailbox.id}`;
  return (
    <div class="space-y-4">
      {mailbox.active ? (
        <div class={`${CARD} p-4`}>
          <h2 class="text-sm font-semibold mb-1">Disable</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">
            No device can log in or send. The mail is kept and new mail is still stored.
            Its setup link ends. After enabling it again, each device must be set up again
            before it can send.
          </p>
          <form method="POST" action={`${base}/disable`}>
            <button
              type="submit"
              class={PLAIN_BUTTON}
              data-confirm="Disable this mailbox? Its devices are logged out and can no longer send."
            >
              Disable mailbox
            </button>
          </form>
        </div>
      ) : (
        <div class={`${CARD} p-4`}>
          <h2 class="text-sm font-semibold mb-1">Enable</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">
            Its devices receive mail again but cannot send. To send, revoke each one and
            set it up again with a new setup link.
          </p>
          <form method="POST" action={`${base}/enable`}>
            <button type="submit" class={PLAIN_BUTTON}>
              Enable mailbox
            </button>
          </form>
        </div>
      )}
      <div class={`${CARD} p-4`}>
        <h2 class="text-sm font-semibold mb-1">Delete</h2>
        <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">
          Deletes the mailbox and <strong>all its mail, for good</strong>. Type{" "}
          <span class="font-mono" safe>
            {mailbox.address}
          </span>{" "}
          to confirm.
        </p>
        <form method="POST" action={`${base}/delete`} class="flex flex-wrap gap-3">
          <input
            type="text"
            name="confirm"
            required
            maxlength="254"
            autocomplete="off"
            aria-label="Address of the mailbox to delete"
            class={INPUT_CLASS}
          />
          <button type="submit" class={DANGER_BUTTON}>
            Delete mailbox
          </button>
        </form>
      </div>
    </div>
  );
}

/** One mailbox with its devices. Live devices first. */
function MailboxView({
  mailbox,
  devices,
  setupLink,
}: MailboxDetails & { setupLink: SetupLinkInfo | null }) {
  const sorted = [
    ...devices.filter(({ revokedAt }) => revokedAt === null),
    ...devices.filter(({ revokedAt }) => revokedAt !== null),
  ];
  return (
    <>
      <div class="flex flex-wrap items-center gap-3 mb-6">
        <h1 class="text-xl font-semibold" safe>
          {mailbox.address}
        </h1>
        <Badge good={mailbox.active} label={mailbox.active ? "Active" : "Disabled"} />
      </div>
      <h2 class="text-sm font-semibold mb-2">Devices</h2>
      {sorted.length === 0 ? (
        <p class="text-sm text-gray-500 dark:text-gray-400 mb-6">
          No device yet, so nobody can open this mailbox. Make a setup link below and send
          it to the person.
        </p>
      ) : (
        <div class={`${CARD} overflow-hidden mb-6`}>
          <table class="w-full text-sm">
            <thead>
              <tr class="border-b border-gray-200 dark:border-gray-800">
                <th class={TH_CLASS}>Name</th>
                <th class={TH_CLASS}>Status</th>
                <th class={TH_CLASS}>Last used</th>
                <th class={TH_CLASS}>Added</th>
                <th class={TH_CLASS}>Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
              {sorted.map((device) => (
                <DeviceRow mailbox={mailbox} device={device} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <SetupLinkCard mailboxId={mailbox.id} link={setupLink} canCreate={mailbox.active} />
      <MailboxActions mailbox={mailbox} />
    </>
  );
}

/** Props of one mailbox's page. */
interface MailboxDetailPageProps {
  mailboxId: number;
  details: MailboxResult<MailboxDetails>;
  /** The latest setup link, `null` when there was none. */
  setupLink: SetupLinkInfo | null;
  /** The link just made, shown once to its maker. */
  revealedLink?: string;
  flash?: FlashBanner;
}

/** One mailbox (#574). */
export function MailboxDetailPage({
  mailboxId,
  details,
  setupLink,
  revealedLink,
  flash,
}: MailboxDetailPageProps) {
  return (
    <BaseLayout title="Mailbox" activeNav="mailboxes">
      <a
        href="/dashboard/mailboxes"
        class="inline-block text-sm text-gray-500 dark:text-gray-400 hover:underline mb-4"
      >
        All mailboxes
      </a>
      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}
      {!!revealedLink && <RevealedLink url={revealedLink} />}
      {details.ok ? (
        <MailboxView {...details.data} setupLink={setupLink} />
      ) : (
        <>
          <ServerProblem reason={details.reason} />
          {/* A link can be revoked while the mailbox server is down. */}
          {setupLink?.state === "waiting" && (
            <div class="mt-4">
              <SetupLinkCard mailboxId={mailboxId} link={setupLink} canCreate={false} />
            </div>
          )}
        </>
      )}
    </BaseLayout>
  );
}
