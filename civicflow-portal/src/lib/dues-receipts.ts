import { currentEmailAddresses, sendToAll } from "@/lib/household-recipients";
import { Prisma, type DuesReceipt } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { formatDate } from "@/lib/calendar-dates";
import { keptCents, toCents } from "@/lib/dues-money";
import { FinanceError } from "@/lib/finance-errors";
import { formatCurrency } from "@/lib/formatting";
import { sendReceiptEmail } from "@/lib/mail";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";
import { generateReceiptNumber } from "@/lib/receipt-mutations";

/**
 * Receipts for dues, one per payment. A receipt is a number and a state; what
 * it says about refunds and reversals is read from the payment each time it is
 * shown or sent, so it can't be out of date.
 */

export interface DuesReceiptActor { userId: string; userEmail?: string | null }

const isUnique = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/** "$50.00 ($20.00 refunded or reversed)" */
export function receiptAmount(payment: { amount: unknown; returnedAmount: unknown }): string {
  const returned = toCents(payment.returnedAmount);
  return `${formatCurrency(payment.amount)}${returned > 0 ? ` (${formatCurrency(returned / 100)} refunded or reversed)` : ""}`;
}

/** The payment's receipt, made if there is none yet. */
export async function issueDuesReceipt(organizationId: string, actor: DuesReceiptActor, paymentId: string): Promise<DuesReceipt> {
  const payment = await prisma.duesPayment.findFirst({ where: { id: paymentId, organizationId }, include: { receipt: true } });
  if (!payment) throw new FinanceError("Payment not found.", 404);
  if (payment.receipt) return payment.receipt;
  if (keptCents(payment) === 0) throw new FinanceError("This payment was reversed or refunded in full, so there is nothing to give a receipt for.", 409);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const receipt = await prisma.duesReceipt.create({
        data: { organizationId, memberId: payment.memberId, duesPaymentId: payment.id, receiptNumber: await generateReceiptNumber(organizationId), createdByUserId: actor.userId },
      });
      await createAuditEvent({
        organizationId, actorUserId: actor.userId, actorEmail: actor.userEmail, action: "receipt", entityType: "dues_receipt", entityId: receipt.id,
        metadata: { duesPaymentId: payment.id, receiptNumber: receipt.receiptNumber },
      });
      return receipt;
    } catch (error) {
      if (!isUnique(error)) throw error;
      const made = await prisma.duesReceipt.findUnique({ where: { duesPaymentId: payment.id } });
      if (made) return made;
    }
  }
  throw new Error("Unable to create a unique receipt number. Please try again.");
}

/**
 * E-mails a receipt to the member, or to every current adult of the household:
 * the address stored for a household may belong to somebody who has left it.
 * It counts as sent only when an e-mail really left.
 */
export async function sendDuesReceipt(organizationId: string, actor: DuesReceiptActor, receiptId: string): Promise<{ sent: boolean; message: string }> {
  const receipt = await prisma.duesReceipt.findFirst({
    where: { id: receiptId, organizationId },
    include: {
      duesPayment: true,
      member: { select: { id: true, email: true, firstName: true, lastName: true, ptaHouseholdBilling: { select: { displayName: true } } } },
      organization: { select: { name: true, email: true, phone: true } },
    },
  });
  if (!receipt) throw new FinanceError("Receipt not found.", 404);
  const recipients = (await currentEmailAddresses(organizationId, [receipt.member], { required: true })).addresses.get(receipt.member.id) ?? [];
  if (recipients.length === 0) return { sent: false, message: "There is no e-mail address on record, so the receipt was not sent. You can print it." };

  let sent = false;
  try {
    const message = {
      organizationName: receipt.organization.name,
      organizationContact: receipt.organization.email || receipt.organization.phone,
      memberName: receipt.member.ptaHouseholdBilling?.displayName ?? `${receipt.member.firstName} ${receipt.member.lastName}`.trim(),
      receiptNumber: receipt.receiptNumber,
      date: formatDate(receipt.duesPayment.paymentDate, await getOrganizationTimeZone(organizationId), "", { dateStyle: "long" }),
      forDues: true,
      amount: receiptAmount(receipt.duesPayment),
    };
    sent = await sendToAll(recipients, (to) => sendReceiptEmail({ to, ...message }));
  } catch (error) {
    console.error(JSON.stringify({ event: "dues_receipt_email_failed", receiptId, reason: error instanceof Error ? error.message : "unknown" }));
    // A receipt that was sent before stays sent; this attempt is only reported.
    await prisma.duesReceipt.updateMany({ where: { id: receiptId, deliveryStatus: { not: "SENT" } }, data: { deliveryStatus: "FAILED", errorMessage: "The e-mail could not be sent." } });
    return { sent: false, message: "The receipt was saved, but the e-mail could not be sent." };
  }
  if (!sent) return { sent: false, message: "The receipt was saved. E-mail is switched off, so it was not sent. You can print it." };
  await prisma.duesReceipt.update({ where: { id: receiptId }, data: { deliveryStatus: "SENT", deliveredAt: new Date(), errorMessage: null } });
  await createAuditEvent({ organizationId, actorUserId: actor.userId, actorEmail: actor.userEmail, action: "receipt.sent", entityType: "dues_receipt", entityId: receiptId, metadata: { receiptNumber: receipt.receiptNumber } });
  return { sent: true, message: "The receipt was sent by e-mail." };
}

/** For the box "give a receipt" on a payment form: the payment is saved whatever happens here. */
export async function receiptForNewPayment(organizationId: string, actor: DuesReceiptActor, paymentId: string): Promise<{ receiptNumber: string | null; message: string }> {
  try {
    const receipt = await issueDuesReceipt(organizationId, actor, paymentId);
    const { message } = await sendDuesReceipt(organizationId, actor, receipt.id);
    return { receiptNumber: receipt.receiptNumber, message };
  } catch (error) {
    console.error(JSON.stringify({ event: "dues_receipt_failed", paymentId, reason: error instanceof Error ? error.message : "unknown" }));
    return { receiptNumber: null, message: "The payment is recorded, but the receipt could not be made. Open the payment to try again." };
  }
}
