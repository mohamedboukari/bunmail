import type { PropsWithChildren } from "@kitajs/html";
import {
  HomeIcon,
  EmailIcon,
  SendIcon,
  KeyIcon,
  MailboxIcon,
  PasskeyIcon,
  TemplateIcon,
  GlobeIcon,
  WebhookIcon,
  WorkspaceIcon,
  InboundIcon,
  NoEntryIcon,
  DocsIcon,
  ThemeIcon,
  LogoutIcon,
  UsersIcon,
  LockIcon,
  DevicesIcon,
  ProfileIcon,
  ShieldIcon,
  AuditIcon,
  LinkIcon,
} from "../assets/icons.tsx";
import { config } from "../../config.ts";
import { hasMailboxServer } from "../../modules/mailboxes/services/mailbox-access.service.ts";
import { PageAssets } from "../static-assets.tsx";
import { WorkspaceSwitcher } from "../components/workspace-switcher.tsx";
import {
  viewerHasSsoLink,
  viewerIsAdmin,
  viewerIsInstanceOwner,
  viewerWorkspace,
} from "../viewer.ts";

/**
 * Props for the base HTML layout shell.
 * Every dashboard page is rendered inside this layout.
 */
interface BaseLayoutProps {
  /** Page title: appended to "BunMail" in the <title> tag */
  title: string;
  /** Currently active nav item: used to highlight the active link */
  activeNav?:
    | "home"
    | "emails"
    | "send"
    | "api-keys"
    | "domains"
    | "templates"
    | "webhooks"
    | "inbound"
    | "mailboxes"
    | "dmarc-reports"
    | "suppressions"
    | "members"
    | "users"
    | "workspaces"
    | "audit-log"
    | "account"
    | "account-profile"
    | "account-sessions"
    | "account-two-factor"
    | "account-passkeys"
    | "account-sso";
}

/**
 * Base HTML layout: wraps every dashboard page.
 *
 * Includes the self-hosted stylesheet and script (`static-assets.tsx`;
 * the script sets the dark theme before paint, hydrates `<time>` elements
 * and stops double submits), sidebar navigation, and a main content area.
 */
export function BaseLayout({
  title,
  activeNav,
  children,
}: PropsWithChildren<BaseLayoutProps>) {
  return (
    <html lang="en" class="h-full">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <title safe>{`${title}: BunMail`}</title>
        {/* Self-hosted stylesheet + script (#255): the script sets the theme before paint */}
        <PageAssets />
      </head>
      {/*
        data-submit-once: dashboard.js disables a form's button once it submits.
        data-workspace: it sends this with every form, so one from before a switch is refused (#534).
      */}
      <body
        class="h-full bg-gray-50 dark:bg-gray-950 text-gray-900 dark:text-gray-100"
        data-submit-once
        data-workspace={viewerWorkspace()?.current.id}
      >
        <div class="flex h-full">
          {/* Sidebar navigation */}
          <Nav activeNav={activeNav} />

          {/* Main content area */}
          <main class="flex-1 overflow-y-auto p-6 lg:p-8">
            <SuspendedBanner />
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}

/** Says on every page of a suspended workspace (#558) why nothing is sent. */
function SuspendedBanner() {
  if (!viewerWorkspace()?.current.suspended) return "";
  return (
    <div
      role="status"
      class="mb-6 px-4 py-3 rounded-lg text-sm border bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-300"
    >
      <strong>This workspace is suspended and cannot send email.</strong> Emails that were
      waiting are held until it is reactivated. Everything else still works. Contact the
      operator of this BunMail instance.
    </div>
  );
}

/**
 * Sidebar navigation component.
 * Shows nav links, the Account group (every role: Profile #546, Active sessions #281,
 * Change password #279), theme toggle, and logout button.
 *
 * Links to admin-only pages (`adminOnly`) are shown to admins and the
 * owner only (#218), and the Users and Workspaces pages
 * (`instanceOwnerOnly`) to the instance owner (#533, #534): what the viewer is comes from the request-scoped
 * holder the session guard fills (`viewer.ts`). When it is unknown they
 * are hidden (fail closed). Display only: the routes check the role.
 */
function Nav({ activeNav }: { activeNav?: string }) {
  const showAdminLinks = viewerIsAdmin();
  const showInstanceLinks = viewerIsInstanceOwner();
  /** Only in the workspace of the configured mailbox server (#574). */
  const showMailboxes = hasMailboxServer(viewerWorkspace()?.current.id ?? "");

  /** Nav items with their labels, paths, and SVG icons */
  const allLinks = [
    { id: "home", label: "Dashboard", href: "/dashboard", icon: HomeIcon },
    { id: "emails", label: "Emails", href: "/dashboard/emails", icon: EmailIcon },
    { id: "send", label: "Send Email", href: "/dashboard/send", icon: SendIcon },
    {
      id: "api-keys",
      label: "API Keys",
      href: "/dashboard/api-keys",
      icon: KeyIcon,
    },
    {
      id: "templates",
      label: "Templates",
      href: "/dashboard/templates",
      icon: TemplateIcon,
    },
    { id: "domains", label: "Domains", href: "/dashboard/domains", icon: GlobeIcon },
    { id: "webhooks", label: "Webhooks", href: "/dashboard/webhooks", icon: WebhookIcon },
    { id: "inbound", label: "Inbound", href: "/dashboard/inbound", icon: InboundIcon },
    {
      id: "mailboxes",
      label: "Mailboxes",
      href: "/dashboard/mailboxes",
      icon: MailboxIcon,
      adminOnly: true,
      hidden: !showMailboxes,
    },
    {
      id: "dmarc-reports",
      label: "DMARC",
      href: "/dashboard/dmarc-reports",
      icon: GlobeIcon,
    },
    {
      id: "suppressions",
      label: "Suppressions",
      href: "/dashboard/suppressions",
      icon: NoEntryIcon,
    },
    {
      id: "members",
      label: "Members",
      href: "/dashboard/members",
      icon: UsersIcon,
      adminOnly: true,
    },
    {
      id: "audit-log",
      label: "Audit log",
      href: "/dashboard/audit-log",
      icon: AuditIcon,
      adminOnly: true,
    },
    {
      id: "users",
      label: "Users",
      href: "/dashboard/users",
      icon: UsersIcon,
      instanceOwnerOnly: true,
    },
    {
      id: "workspaces",
      label: "Workspaces",
      href: "/dashboard/workspaces",
      icon: WorkspaceIcon,
      instanceOwnerOnly: true,
    },
  ];
  const links = allLinks.filter(
    (link) =>
      !link.hidden &&
      (showAdminLinks || !link.adminOnly) &&
      (showInstanceLinks || !link.instanceOwnerOnly),
  );

  return (
    <aside class="w-64 shrink-0 bg-white dark:bg-gray-900 border-r border-gray-200 dark:border-gray-800 flex flex-col">
      {/* Logo / Brand */}
      <div class="p-5 border-b border-gray-200 dark:border-gray-800">
        <a href="/dashboard" class="text-lg font-semibold tracking-tight">
          BunMail
        </a>
        <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
          Self-hosted email API
        </p>
      </div>

      {/* The workspace this page shows, and the way to another (#534) */}
      <WorkspaceSwitcher />

      {/* Navigation links */}
      <nav class="flex-1 p-3 space-y-1">
        {links.map((link) => {
          const isActive = activeNav === link.id;
          return (
            <a
              href={link.href}
              class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                isActive
                  ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                  : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
              }`}
            >
              <link.icon />
              <span safe>{link.label}</span>
            </a>
          );
        })}
      </nav>

      {/* Bottom actions: own account, docs, theme toggle + logout */}
      <div class="p-3 border-t border-gray-200 dark:border-gray-800 space-y-1">
        {/* Account group: every role manages its own name (#546), sessions (#281), password (#279), two-factor (#220), passkeys (#223) and SSO links (#224) */}
        <p class="px-3 pt-1 pb-0.5 text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">
          Account
        </p>
        <a
          href="/dashboard/account/profile"
          class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            activeNav === "account-profile"
              ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
              : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
          }`}
        >
          <ProfileIcon />
          Profile
        </a>
        <a
          href="/dashboard/account/sessions"
          class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            activeNav === "account-sessions"
              ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
              : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
          }`}
        >
          <DevicesIcon />
          Active sessions
        </a>
        <a
          href="/dashboard/account/password"
          class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            activeNav === "account"
              ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
              : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
          }`}
        >
          <LockIcon />
          Change password
        </a>
        <a
          href="/dashboard/account/two-factor"
          class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            activeNav === "account-two-factor"
              ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
              : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
          }`}
        >
          <ShieldIcon />
          Two-factor
        </a>
        <a
          href="/dashboard/account/passkeys"
          class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            activeNav === "account-passkeys"
              ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
              : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
          }`}
        >
          <PasskeyIcon />
          Passkeys
        </a>
        {/* Sign-in methods (#224): when single sign-on providers are configured, or the viewer still holds a link */}
        {(config.sso.providers.length > 0 || viewerHasSsoLink()) && (
          <a
            href="/dashboard/account/sso"
            class={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
              activeNav === "account-sso"
                ? "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                : "text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
            }`}
          >
            <LinkIcon />
            Sign-in methods
          </a>
        )}
        <a
          href="/api/docs"
          target="_blank"
          class="flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100 w-full transition-colors"
        >
          <DocsIcon />
          API Docs
        </a>
        <button
          type="button"
          data-action="toggle-theme"
          class="flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100 w-full transition-colors"
        >
          <ThemeIcon />
          <span id="theme-label">Toggle theme</span>
        </button>

        {/* Logout form */}
        <form method="POST" action="/dashboard/logout">
          <button
            type="submit"
            class="flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100 w-full transition-colors"
          >
            <LogoutIcon />
            Logout
          </button>
        </form>
      </div>
    </aside>
  );
}
