import { t, type Context } from "elysia";
import { logger } from "../../utils/logger.ts";
import * as profileService from "../../modules/users/services/profile.service.ts";
import { AccountProfilePage } from "../routes/account-profile.tsx";
import { memberGuard } from "../guards.tsx";
import { dashboardClient } from "../lib/audit.ts";
import { errorMessage } from "../lib/error-message.ts";
import { FLASH_QUERY, flashUrl, toFlash } from "../lib/flash.ts";
import type { FlashCode } from "../lib/flash-codes.ts";
import { redirect, setNoStore } from "../lib/responses.ts";
import type { accountPasswordPages } from "./account-password.plugin.tsx";

/** Banner per outcome of a save. */
const RESULT_FLASH: Record<profileService.SaveNameResult, FlashCode> = {
  saved: "profile_name_saved",
  unchanged: "profile_name_saved",
  removed: "profile_name_removed",
  invalid_name: "profile_name_invalid",
};

/** Redirects to the Profile page with a flash banner. */
function toProfilePage(set: Context["set"], code: FlashCode): string {
  return redirect(set, flashUrl("/dashboard/account/profile", code));
}

/**
 * The Profile page (#546) and its POST: the signed-in user's own name,
 * every role. Takes the instance the password routes were registered on,
 * so the route types chain exactly as in one `accountPages` chain.
 */
export function accountProfilePages(app: ReturnType<typeof accountPasswordPages>) {
  return (
    app
      /** GET /dashboard/account/profile */
      .get(
        "/account/profile",
        async ({ query, auth, set }) => {
          setNoStore(set);
          return (
            <AccountProfilePage
              email={auth.user.email}
              name={await profileService.getOwnName(auth.user.id)}
              flash={toFlash(query.flash, query.flashN)}
            />
          );
        },
        { beforeHandle: memberGuard, query: t.Object({ ...FLASH_QUERY }) },
      )

      /**
       * POST /dashboard/account/profile
       * Saves the name of `auth.user.id`, never of an id from the request.
       * No password: a name gives no access. The body schema only caps the
       * length: a schema failure answers JSON, not a page.
       */
      .post(
        "/account/profile",
        async ({ body, auth, set, request, server }) => {
          const userId = auth.user.id;
          try {
            const result = await profileService.saveOwnName(
              userId,
              body.name,
              dashboardClient(request, server),
            );
            if (result === "invalid_name") {
              logger.warn("Account name refused", { userId });
            } else {
              logger.info("Account name saved", { userId, result });
            }
            return toProfilePage(set, RESULT_FLASH[result]);
          } catch (error: unknown) {
            logger.error("Saving an account name failed", {
              userId,
              error: errorMessage(error),
            });
            return toProfilePage(set, "profile_name_failed");
          }
        },
        {
          beforeHandle: memberGuard,
          body: t.Object({ name: t.String({ maxLength: 1024 }) }),
        },
      )
  );
}
