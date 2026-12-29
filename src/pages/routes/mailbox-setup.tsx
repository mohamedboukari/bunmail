import type { PropsWithChildren } from "@kitajs/html";
import type { MailAppSettings } from "../../modules/mailboxes/types/mailbox.types.ts";
import { INPUT_CLASS, LABEL_CLASS, SetupShell } from "./setup.tsx";

/**
 * The public pages behind a mailbox setup link (#574), for a person without
 * a BunMail account. Every dynamic value is escaped; the token and the
 * passwords are never in a URL that these pages make.
 */

const BUTTON_CLASS =
  "w-full mt-4 px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors";
const TEXT_CLASS = "text-sm text-gray-600 dark:text-gray-400";
const NOTICE_CLASS =
  "bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800 rounded-lg px-4 py-3 text-sm";

interface MailboxSetupPageProps {
  token: string;
  address: string;
  /** The name typed before, after an error. */
  device?: string;
  error?: string;
}

/** The form: name the device and confirm. */
export function MailboxSetupPage({
  token,
  address,
  device = "",
  error,
}: MailboxSetupPageProps) {
  return (
    <SetupShell title="Set up your mailbox" subtitle="Set up your mailbox">
      {!!error && (
        <div
          role="alert"
          class="bg-red-50 text-red-800 border border-red-200 dark:bg-red-950 dark:text-red-200 dark:border-red-800 rounded-lg px-4 py-3 text-sm mb-4"
          safe
        >
          {error}
        </div>
      )}
      <p class={`${TEXT_CLASS} mb-4`}>
        Your mailbox:{" "}
        <span class="font-medium text-gray-900 dark:text-gray-100" safe>
          {address}
        </span>
      </p>
      <p class={`${TEXT_CLASS} mb-4`}>
        This link sets up <strong>one</strong> device and works once. Open it on the
        phone, tablet or computer where you want to read your mail.
      </p>
      <form method="POST" action="/mailbox-setup" data-submit-once>
        <input type="hidden" name="token" value={token} />
        <label for="device" class={LABEL_CLASS}>
          Name of this device
        </label>
        <input
          type="text"
          id="device"
          name="device"
          required
          maxlength="64"
          autocomplete="off"
          placeholder="My iPhone"
          value={device}
          class={INPUT_CLASS}
        />
        <button type="submit" class={BUTTON_CLASS}>
          Set up this device
        </button>
      </form>
    </SetupShell>
  );
}

/** One line of the server settings. */
function Setting({ label, value }: { label: string; value: string }) {
  return (
    <div class="py-1.5">
      <dt class="text-xs text-gray-500 dark:text-gray-400" safe>
        {label}
      </dt>
      <dd class="font-mono text-sm break-all select-all" safe>
        {value}
      </dd>
    </div>
  );
}

function SettingGroup({ title, children }: PropsWithChildren<{ title: string }>) {
  return (
    <section class="mt-6">
      <h3 class="text-sm font-semibold" safe>
        {title}
      </h3>
      {children}
    </section>
  );
}

function Settings({ children }: PropsWithChildren) {
  return <dl class="mt-2 divide-y divide-gray-100 dark:divide-gray-800">{children}</dl>;
}

/** The two passwords, once: as a setup file for Apple devices and as settings. */
export function MailboxSetupDonePage({
  token,
  settings,
}: {
  token: string;
  settings: MailAppSettings;
}) {
  const { address, device, servers } = settings;
  return (
    <SetupShell title="Your mailbox is ready" subtitle="Your mailbox is ready">
      <p class={`${NOTICE_CLASS} mb-4`}>
        Keep this page open until your mail works. The passwords are shown only now. If
        you lose them, ask for a new link.
      </p>
      <p class={`${TEXT_CLASS} mb-6`}>
        On Android or Windows, scroll down to <strong>Any other mail app</strong>.
      </p>

      <h2 class="text-base font-semibold mb-2">iPhone, iPad or Mac</h2>
      <form method="POST" action="/mailbox-setup/file">
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="incoming" value={device.incomingPassword} />
        <input type="hidden" name="outgoingUser" value={device.outgoingUserName} />
        <input type="hidden" name="outgoing" value={device.outgoingPassword} />
        <label for="name" class={LABEL_CLASS}>
          Your name, as others see it (optional)
        </label>
        <input
          type="text"
          id="name"
          name="name"
          maxlength="100"
          autocomplete="name"
          class={INPUT_CLASS}
        />
        <button type="submit" class={BUTTON_CLASS}>
          Get the setup file
        </button>
      </form>
      <ol class={`${TEXT_CLASS} list-decimal pl-5 mt-4 space-y-1`}>
        <li>Allow the download.</li>
        <li>
          iPhone or iPad: open <strong>Settings</strong>, tap{" "}
          <strong>Profile Downloaded</strong>, then <strong>Install</strong>.
        </li>
        <li>
          Mac: open the file, then <strong>System Settings</strong>,{" "}
          <strong>General</strong>, <strong>Device Management</strong>.
        </li>
        <li>
          Your device says <strong>Not Signed</strong>. That is expected for this file.
        </li>
        <li>Delete the downloaded file afterwards: it holds your passwords.</li>
      </ol>

      <h2 class="text-base font-semibold mt-8">Any other mail app</h2>
      <p class={`${TEXT_CLASS} mt-1`}>
        For Gmail, Outlook, Thunderbird and others. Add an account by hand and choose{" "}
        <strong>IMAP</strong> if the app asks. It needs two servers, and{" "}
        <strong>each server has its own password</strong>.
      </p>
      <SettingGroup title="1. Receiving mail">
        <p class={TEXT_CLASS}>
          Your app calls this <strong>Incoming</strong> or <strong>IMAP</strong>.
        </p>
        <Settings>
          <Setting label="Server" value={servers.imap.host} />
          <Setting label="Port and security" value={`${servers.imap.port}, SSL/TLS`} />
          <Setting label="User name" value={address} />
          <Setting label="Receiving password" value={device.incomingPassword} />
        </Settings>
      </SettingGroup>
      <SettingGroup title="2. Sending mail">
        <p class={TEXT_CLASS}>
          Your app calls this <strong>Outgoing</strong> or <strong>SMTP</strong>.
        </p>
        <p class={`${NOTICE_CLASS} mt-2`}>
          Your app may fill in your email address and the receiving password here. Replace
          both with the user name and the password below.
        </p>
        <Settings>
          <Setting label="Server" value={servers.smtp.host} />
          <Setting
            label="Port and security"
            value={`${servers.smtp.port}, ${servers.smtp.security === "TLS" ? "SSL/TLS" : "STARTTLS"}`}
          />
          <Setting label="User name" value={device.outgoingUserName} />
          <Setting label="Sending password" value={device.outgoingPassword} />
        </Settings>
      </SettingGroup>
      <p class={`${TEXT_CLASS} mt-4`}>
        If the app says the user name or password is incorrect, check that each password
        is in its own place. The sending password starts with{" "}
        <span class="font-mono">bm_live_</span>.
      </p>
    </SetupShell>
  );
}

/** The one answer to every link that cannot be used. */
export function MailboxSetupInvalidPage() {
  return (
    <SetupShell title="This link does not work" subtitle="Set up your mailbox">
      <h2 class="text-base font-semibold mb-2">This link does not work</h2>
      <p class={TEXT_CLASS}>
        It works once and for two days, and a newer link replaces it. Ask the person who
        sent it for a new one.
      </p>
    </SetupShell>
  );
}

export function MailboxSetupTooManyPage() {
  return (
    <SetupShell title="Too many requests" subtitle="Set up your mailbox">
      <h2 class="text-base font-semibold mb-2">Too many requests</h2>
      <p class={TEXT_CLASS}>Wait a minute, then open the link again.</p>
    </SetupShell>
  );
}
