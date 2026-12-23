import { BaseLayout } from "../layouts/base.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { INVITE_NAME_MAX_LENGTH } from "../../modules/users/services/invite-policy.service.ts";
import { INPUT_CLASS, LABEL_CLASS } from "./setup.tsx";

/** Props for the Profile page (#546). */
interface AccountProfilePageProps {
  /** The signed-in account's email, read only here. */
  email: string;
  /** The stored display name, `null` when there is none. */
  name: string | null;
  /** Optional banner after a save. */
  flash?: { message: string; type: "success" | "error" };
}

/**
 * Profile page (#546, every role): the signed-in user's own display name.
 * Every dynamic value is escaped.
 */
export function AccountProfilePage({ email, name, flash }: AccountProfilePageProps) {
  return (
    <BaseLayout title="Profile" activeNav="account-profile">
      <h1 class="text-xl font-semibold mb-6">Profile</h1>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      <div class="max-w-md bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-6">
        <p class="text-sm text-gray-600 dark:text-gray-400 mb-4">
          Account:{" "}
          <span class="font-medium text-gray-900 dark:text-gray-100" safe>
            {email}
          </span>
        </p>

        <form method="POST" action="/dashboard/account/profile">
          <label for="name" class={LABEL_CLASS}>
            Your name
          </label>
          <input
            type="text"
            id="name"
            name="name"
            autocomplete="name"
            maxlength={String(INVITE_NAME_MAX_LENGTH)}
            value={name ?? ""}
            class={INPUT_CLASS}
          />
          <p class="text-xs text-gray-500 dark:text-gray-400 mt-1.5 mb-4">
            Shown to the other people in your workspaces and in the invitations you send.
            Leave it empty to show your email address instead.
          </p>
          <button
            type="submit"
            class="w-full px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors"
          >
            Save
          </button>
        </form>
      </div>
    </BaseLayout>
  );
}
