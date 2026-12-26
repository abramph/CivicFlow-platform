import { withApiErrorHandling } from "@/lib/api-route";
import { requirePtaAccess } from "@/lib/labs/pta/guard";
import { recordManualPtaDuesPayment } from "@/lib/labs/pta/dues";
import { storedDayFromInput } from "@/lib/calendar-dates";
import { receiptForNewPayment } from "@/lib/dues-receipts";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { dayText, parseJsonBody, z } from "@/lib/validation";
import { DuesPaymentMethod } from "@prisma/client";

const bodySchema = z.object({
  amountCents: z.number().int().positive(),
  method: z.nativeEnum(DuesPaymentMethod),
  paymentDate: dayText,
  reference: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  confirmOverpayment: z.boolean().optional(),
  receipt: z.boolean().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ householdId: string; chargeId: string }> }) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requirePtaAccess("pta:dues:manage");
    const { householdId, chargeId } = await params;
    const { receipt: wantsReceipt, paymentDate, ...input } = await parseJsonBody(request, bodySchema);
    const payment = await recordManualPtaDuesPayment({ organizationId, householdId, duesChargeId: chargeId, actorUserId: session.userId, actorEmail: session.userEmail, paymentDate: storedDayFromInput(paymentDate, await getOrganizationTimeZone(organizationId)), ...input });
    const receipt = wantsReceipt ? await receiptForNewPayment(organizationId, { userId: session.userId, userEmail: session.userEmail }, payment.id) : undefined;
    return Response.json({ ok: true, data: payment, receipt });
  });
}
