import type { AttemptLimiter } from "../types/user.types.ts";
import { verifyPassword } from "./password.service.ts";
import { passwordHashOf } from "./two-factor.service.ts";

/**
 * Checks the signed-in account's own password before it hands ownership
 * to another account (#218, #533): the instance, or a workspace. The
 * attempt is counted at once, before the verify, in the same atomic step
 * as the budget check (#185), so a parallel burst cannot run more argon2id
 * verifies than the budget allows. Call it outside the owner lock, so the
 * lock is never held during argon2id; the caller clears the budget once
 * the change is applied.
 *
 * @returns why it is refused, or `null` when the password is right.
 */
export async function ownPasswordRefusal(
  userId: string,
  password: string,
  limiter: AttemptLimiter,
): Promise<"rate_limited" | "wrong_password" | null> {
  if (await limiter.take()) return "rate_limited";
  const hash = await passwordHashOf(userId);
  return hash !== null && (await verifyPassword(password, hash))
    ? null
    : "wrong_password";
}
