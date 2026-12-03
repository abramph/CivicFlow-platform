import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { peekToken } from "@/lib/auth-tokens";
import { getAccountDeletionPreflight } from "@/lib/account-deletion";
import { requireRateLimit } from "@/lib/rate-limit";

/**
 * What deleting THIS account will do, shown before the person confirms:
 * whether it is currently blocked (sole owner of an organization) and which
 * recurring gifts will be cancelled. Read-only — it changes nothing and does
 * not consume the emailed link.
 *
 * Identity comes from exactly one of:
 *  - `token`: the emailed account-deletion link (signed-out flow), or
 *  - the signed-in session (Settings -> Delete Account).
 * Never from an email address or user id in the request, so it cannot be
 * used to look up anyone else's organizations or gifts.
 */
const preflightSchema = z.object({
  token: z.string().min(1).optional(),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({
      scope: "account:delete-preflight",
      request,
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });
    if (limited) return limited;

    const input = await parseJsonBody(request, preflightSchema);

    let userId: string;
    if (input.token) {
      const result = await peekToken(input.token, "account_deletion");
      if (!result.ok) throw new ValidationError(result.error);
      userId = result.userId;
    } else {
      const session = await getServerSession(authOptions);
      if (!session?.userId) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      userId = session.userId;
    }

    const preflight = await getAccountDeletionPreflight(userId);
    return Response.json({
      ok: true,
      canDelete: preflight.blockedByOrganizations.length === 0,
      blockedByOrganizations: preflight.blockedByOrganizations,
      recurringGifts: preflight.recurringGifts,
    });
  });
}
