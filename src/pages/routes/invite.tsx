import {
  SETUP_PASSWORD_MAX_LENGTH,
  SETUP_PASSWORD_MIN_LENGTH,
} from "../../modules/users/services/owner-setup-policy.service.ts";
import { INVITE_NAME_MAX_LENGTH } from "../../modules/users/services/invite-policy.service.ts";
import type { InviteRole } from "../../modules/users/types/user.types.ts";
import { INPUT_CLASS, LABEL_CLASS, SetupShell } from "./setup.tsx";

/**
 * Invitation accept pages (#217): standalone like the owner setup pages
 * (no sidebar, no session), reached from the invitation link. They share
 * the setup shell, so they carry the same strict-origin referrer meta tag
 * on top of the route's `Referrer-Policy` header: the form page has the
 * token in its URL and loads the Tailwind CDN script.
 */

/** The filled button of the main action. */
const PRIMARY_BUTTON_CLASS =
  "w-full mt-4 px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors";

/** The outlined button of the other action. */
const SECONDARY_BUTTON_CLASS =
  "w-full px-4 py-2 border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 text-sm font-medium rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors";

/** What the invitation is for: workspace, address and role. */
function InvitationFacts({
  workspaceName,
  email,
  role,
}: {
  workspaceName: string;
  email: string;
  role: InviteRole;
}) {
  return (
    <div class="text-sm text-gray-600 dark:text-gray-400 mb-4 space-y-1">
      <p>
        Workspace:{" "}
        <span class="font-medium text-gray-900 dark:text-gray-100" safe>
          {workspaceName}
        </span>
      </p>
      <p>
        Account:{" "}
        <span class="font-medium text-gray-900 dark:text-gray-100" safe>
          {email}
        </span>
      </p>
      <p>
        Role: <span class="font-medium text-gray-900 dark:text-gray-100">{role}</span>
      </p>
    </div>
  );
}

/** Goes to sign in, with the invitation kept for after it (#533). */
function SignInForm({ token }: { token: string }) {
  return (
    <form method="POST" action="/dashboard/invite/sign-in">
      <input type="hidden" name="token" value={token} />
      <button type="submit" class={SECONDARY_BUTTON_CLASS}>
        I already have an account
      </button>
    </form>
  );
}

/**
 * Accept form: the invitee picks a display name and a password, or says
 * they have an account and signs in (#533). The page is the same whether
 * or not an account holds the address: the link may have been handed over
 * by the inviter, who must not learn it from here.
 *
 * The token rides in a hidden input (escaped attribute) so the POST can
 * spend it; it is never rendered as text. The action is the fixed
 * `/dashboard/invite`, never derived from the request.
 *
 * @param token Well-formed, live invitation token from the link.
 * @param workspaceName The workspace it invites into (#533).
 * @param email The invited address, shown so the invitee knows which
 *              account they are creating.
 * @param role  Role the account will get.
 * @param name  The name from a failed submission, to keep it filled in.
 * @param error Optional name or password-policy message.
 */
export function InviteAcceptPage({
  token,
  workspaceName,
  email,
  role,
  name,
  error,
}: {
  token: string;
  workspaceName: string;
  email: string;
  role: InviteRole;
  name?: string;
  error?: string;
}) {
  return (
    <SetupShell title="Accept invitation" subtitle="Join a BunMail workspace">
      {!!error && (
        <div
          class="bg-red-50 text-red-800 border border-red-200 dark:bg-red-950 dark:text-red-200 dark:border-red-800 rounded-lg px-4 py-3 text-sm mb-4"
          safe
        >
          {error}
        </div>
      )}

      <InvitationFacts workspaceName={workspaceName} email={email} role={role} />

      <form method="POST" action="/dashboard/invite">
        <input type="hidden" name="token" value={token} />

        <label for="name" class={LABEL_CLASS}>
          Your name
        </label>
        <input
          type="text"
          id="name"
          name="name"
          required
          autofocus
          autocomplete="name"
          maxlength={String(INVITE_NAME_MAX_LENGTH)}
          value={name ?? ""}
          class={`${INPUT_CLASS} mb-4`}
        />

        <label for="password" class={LABEL_CLASS}>
          Password
        </label>
        <input
          type="password"
          id="password"
          name="password"
          required
          autocomplete="new-password"
          minlength={String(SETUP_PASSWORD_MIN_LENGTH)}
          maxlength={String(SETUP_PASSWORD_MAX_LENGTH)}
          class={INPUT_CLASS}
        />
        {/* A numeric constant: nothing to escape. */}
        <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 mb-4">
          At least {SETUP_PASSWORD_MIN_LENGTH} characters. A passphrase works well.
        </p>

        <label for="confirm" class={LABEL_CLASS}>
          Confirm password
        </label>
        <input
          type="password"
          id="confirm"
          name="confirm"
          required
          autocomplete="new-password"
          minlength={String(SETUP_PASSWORD_MIN_LENGTH)}
          maxlength={String(SETUP_PASSWORD_MAX_LENGTH)}
          class={INPUT_CLASS}
        />

        <button type="submit" class={PRIMARY_BUTTON_CLASS}>
          Create account
        </button>
      </form>

      <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-800">
        <SignInForm token={token} />
      </div>
    </SetupShell>
  );
}

/**
 * Shown for every unusable invitation link: missing, malformed, unknown,
 * expired, used or revoked. One message for all of them, so the response
 * is no oracle, and it never echoes the token.
 */
export function InviteInvalidPage() {
  return (
    <SetupShell title="Invalid invitation" subtitle="Invitation">
      <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">
        This invitation link is not valid
      </h2>
      <p class="text-sm text-gray-600 dark:text-gray-400">
        It may have expired, already been used, or been replaced by a newer invitation.
        Only the most recent link works. Ask the person who invited you to send a new one.
      </p>
    </SetupShell>
  );
}

/**
 * Shown when the workspace is at its limit of members (#559). The
 * invitation is still open: the same link works once there is a place.
 */
export function InviteWorkspaceFullPage() {
  return (
    <SetupShell title="Workspace full" subtitle="Invitation">
      <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">
        This workspace has reached its member limit
      </h2>
      <p class="text-sm text-gray-600 dark:text-gray-400">
        You have not joined it. Ask the person who invited you to make room, then open the
        link from your invitation again.
      </p>
    </SetupShell>
  );
}

/**
 * Shown when the create form was sent for an address that has an account
 * (#533): the invitation is still good, by signing in.
 */
export function InviteAccountExistsPage({ token }: { token: string }) {
  return (
    <SetupShell title="Account exists" subtitle="Invitation">
      <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">
        An account already exists for this address
      </h2>
      <p class="text-sm text-gray-600 dark:text-gray-400 mb-4">
        Sign in with it to accept the invitation.
      </p>
      <SignInForm token={token} />
    </SetupShell>
  );
}

/**
 * The confirmation of a signed-in account (#533). The token rides in the
 * form, so what is accepted is the invitation shown here, whatever another
 * tab did to the cookie since.
 */
export function InviteConfirmPage({
  token,
  workspaceName,
  email,
  role,
}: {
  token: string;
  workspaceName: string;
  email: string;
  role: InviteRole;
}) {
  return (
    <SetupShell title="Accept invitation" subtitle="Join a BunMail workspace">
      <InvitationFacts workspaceName={workspaceName} email={email} role={role} />
      <form method="POST" action="/dashboard/invite/accept">
        <input type="hidden" name="token" value={token} />
        <button type="submit" class={PRIMARY_BUTTON_CLASS}>
          Join this workspace
        </button>
      </form>
      <p class="text-center text-sm mt-4">
        <a href="/dashboard" class="underline text-gray-600 dark:text-gray-400">
          Not now
        </a>
      </p>
    </SetupShell>
  );
}

/**
 * Shown when the signed-in account is not the invited one (#533). Names
 * both addresses: the browser holds the link and the session.
 */
export function InviteWrongAccountPage({
  invitedEmail,
  email,
}: {
  invitedEmail: string;
  email: string;
}) {
  return (
    <SetupShell title="Another account" subtitle="Invitation">
      <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">
        This invitation is for another account
      </h2>
      <p class="text-sm text-gray-600 dark:text-gray-400 mb-4">
        It was sent to{" "}
        <span class="font-medium text-gray-900 dark:text-gray-100" safe>
          {invitedEmail}
        </span>
        , and you are signed in as{" "}
        <span class="font-medium text-gray-900 dark:text-gray-100" safe>
          {email}
        </span>
        . Sign out, then sign in with the invited account.
      </p>
      <form method="POST" action="/dashboard/logout">
        <button type="submit" class={SECONDARY_BUTTON_CLASS}>
          Sign out
        </button>
      </form>
    </SetupShell>
  );
}
