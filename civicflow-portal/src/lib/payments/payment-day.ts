import type { Prisma } from "@prisma/client";
import { calendarDay, formatDate, todayIn, usableTimeZone } from "@/lib/calendar-dates";
import { FinanceError } from "@/lib/finance-errors";
import { prisma } from "@/lib/prisma";

/**
 * A recorded payment is money that has arrived, so its day can't be after
 * today in the organization's time zone. A post-dated check is only ever a
 * member's PENDING report: it changes no balance, and an officer can approve
 * it from its own day on (payment-report-mutations.ts).
 */
export const FUTURE_PAYMENT_MESSAGE = "The payment date can't be in the future. Record the payment once the money has arrived.";

export const isFutureDay = (date: Date, timeZone: string, now = new Date()) => calendarDay(date, timeZone) > todayIn(timeZone, now);

type Reader = Pick<Prisma.TransactionClient, "orgSettings">;

/** Not React's cached reading: this also runs inside transactions and imports. */
export async function paymentTimeZone(organizationId: string, db: Reader = prisma): Promise<string> {
  return usableTimeZone((await db.orgSettings.findUnique({ where: { organizationId }, select: { timezone: true } }))?.timezone);
}

export async function requireArrivedPayment(organizationId: string, date: Date, db?: Reader): Promise<void> {
  if (isFutureDay(date, await paymentTimeZone(organizationId, db))) throw new FinanceError(FUTURE_PAYMENT_MESSAGE);
}

/** What a member may report: a payment made, or a check they have dated later. */
export async function requireReportableDay(organizationId: string, date: Date, method: string): Promise<void> {
  if (method === "CHECK" || !isFutureDay(date, await paymentTimeZone(organizationId))) return;
  throw new FinanceError("The payment date can't be in the future. Only a check can be reported with a later date.");
}

/** A post-dated check becomes a payment on its own day at the earliest. */
export async function requireApprovableDay(organizationId: string, date: Date, db?: Reader): Promise<void> {
  const timeZone = await paymentTimeZone(organizationId, db);
  if (!isFutureDay(date, timeZone)) return;
  throw new FinanceError(`This payment is dated ${formatDate(date, timeZone)}. It stays pending: approve it on or after that day, once the money has arrived.`, 409);
}
