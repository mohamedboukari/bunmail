import { t } from "elysia";
import { HomePage } from "../routes/home.tsx";
import { memberGuard, roleAtLeast } from "../guards.tsx";
import * as statsService from "../../modules/emails/services/stats.service.ts";
import { peekReverseDnsStatus } from "../../modules/domains/services/sending-ips.service.ts";
import { getDnsblStatus } from "../../modules/domains/services/sending-ip-dnsbl.service.ts";
import { dbSnapshot } from "../../modules/metrics/services/metrics.service.ts";
import { FLASH_QUERY, toFlash } from "../lib/flash.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";

/** Dashboard home (#291): the stat cards. */
export function homePages(app: GuardedDashboard) {
  return (
    app
      /**
       * GET /dashboard
       * Dashboard home: shows stat cards with overview counts.
       */
      .get(
        "/",
        async ({ auth, query }) => {
          const stats = await statsService.getDashboardStats(auth.workspaceId);
          const isAdmin = roleAtLeast(auth.user.role, "admin");
          return (
            <HomePage
              stats={stats}
              flash={toFlash(query.flash, query.flashN)}
              canInvite={isAdmin}
              /** Queue, webhook backlog, suppressions (#362): operations detail, admins and the owner only. */
              systemHealth={isAdmin ? { snapshot: await dbSnapshot() } : undefined}
              /** Sending IPs are infrastructure detail: admins and the owner only (#248). */
              serverIdentity={isAdmin ? { status: peekReverseDnsStatus() } : undefined}
              /** The DNSBL self-check (#250), also infrastructure detail. */
              blocklists={isAdmin ? getDnsblStatus() : undefined}
            />
          );
        },
        { beforeHandle: memberGuard, query: t.Object(FLASH_QUERY) },
      )
  );
}
