import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { peekToken } from "@/lib/auth-tokens";
import { deleteUserAccountDetailed } from "@/lib/account-deletion";
import { requireRateLimit } from "@/lib/rate-limit";

const confirmSchema = z.object({
  token: z.string().min(1),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await requireRateLimit({
      scope: "account:delete-confirm",
      request,
      limit: 20,
      windowMs: 15 * 60 * 1000,
    });
    if (limited) return limited;

    const input = await parseJsonBody(request, confirmSchema);

    // The link is validated but NOT consumed here. Deletion can legitimately
    // be refused for a reason the person can fix — they are the only owner
    // of an organization, or the payment provider would not cancel a
    // recurring gift — and consuming the link first (as this route used to)
    // forced them to request a new one for nothing. Keeping it valid grants
    // nothing: every confirmation re-runs all eligibility checks, the link
    // still expires on its normal schedule, and a successful deletion
    // removes every token of the account, which is what makes it single-use.
    const result = await peekToken(input.token, "account_deletion");
    if (!result.ok) {
      throw new ValidationError(result.error);
    }

    // A sole-owner block or a failed recurring-gift cancellation (both
    // AccountDeletionError) propagates to withApiErrorHandling and surfaces
    // plainly — the person confirming via emailed link has already proven
    // control of the inbox, equivalent to an identity check, so telling them
    // exactly what blocks deletion here is useful, not a leak.
    const outcome = await deleteUserAccountDetailed({ userId: result.userId });
    return Response.json({
      ok: true,
      result: outcome.outcome,
      cancelledRecurringGifts: outcome.cancelledRecurringGifts,
    });
  });
}
