import { withApiErrorHandling } from "@/lib/api-route";
import { requireMobilePaymentsPermission } from "@/lib/mobile-admin-payments";
import { PERMISSIONS } from "@/lib/rbac";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";
import { phonePaymentDay, recordCorrection } from "@/lib/payments/legacy-phone-date";
import { resolveAndRecordDuesPayment, createDuesPaymentSchema } from "@/lib/dues-payment-creation";

const bodySchema = createDuesPaymentSchema.extend({ organizationId: z.string().min(1) });

/**
 * POST /api/mobile/admin/dues/payments
 * Mirrors src/app/api/dues/payments/route.ts exactly, delegating to the
 * same resolveAndRecordDuesPayment() (member/charge/account resolution +
 * recordDuesPayment()).
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({
      scope: "api:mobile:admin:dues:write",
      request,
      limit: 30,
      windowMs: 60_000,
    });
    if (rateLimited) return rateLimited;

    const { organizationId, ...input } = await parseJsonBody(request, bodySchema);
    const { userId, email } = await requireMobilePaymentsPermission(request, organizationId, "managePayments", PERMISSIONS.DUES_WRITE);

    const day = await phonePaymentDay(request, organizationId, new Date(input.paymentDate));
    const result = await resolveAndRecordDuesPayment(organizationId, { userId, userEmail: email }, day.correction ? { ...input, paymentDate: day.date.toISOString() } : input);
    if (!result.ok) {
      return Response.json({ ok: false, error: result.error }, { status: result.status });
    }

    await recordCorrection(day, { organizationId, actorUserId: userId, actorEmail: email, entityType: "dues_payment", entityId: result.data.id });

    return Response.json({ ok: true, data: result.data }, { status: 201 });
  });
}
