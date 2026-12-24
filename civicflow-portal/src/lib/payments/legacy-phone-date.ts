import { createAuditEvent } from "@/lib/audit";
import { addDays, momentDay, storedDay, todayIn } from "@/lib/calendar-dates";
import { paymentTimeZone } from "@/lib/payments/payment-day";

/**
 * Phone apps before 1.2.0 fill in "today" as the day in universal time. West
 * of it that is tomorrow for some hours every evening, so a payment made today
 * arrives with a day that has not begun, and would be refused.
 *
 * Only that fault is corrected, to the organization's own today. All of this
 * must be true:
 *  - the request has no X-App-Version, which every app from 1.2.0 on sends;
 *  - the time is exactly 00:00 universal time, as those apps send a day;
 *  - the day is today in universal time, and
 *  - that same day is tomorrow for the organization.
 * Any other later day is refused as before. The caller writes down what was
 * received with recordCorrection(). Remove this file, and its four calls, when
 * no app before 1.2.0 is in use.
 */
export interface PhoneDay {
  date: Date;
  /** Set when the date was corrected: the days as received and as recorded. */
  correction: { receivedDay: string; recordedDay: string; timeZone: string } | null;
}

export async function phonePaymentDay(request: Request, organizationId: string, received: Date, now = new Date()): Promise<PhoneDay> {
  const asReceived: PhoneDay = { date: received, correction: null };
  if (request.headers.get("x-app-version") || received.getTime() % 86_400_000 !== 0) return asReceived;
  const receivedDay = received.toISOString().slice(0, 10);
  if (receivedDay !== momentDay(now, "UTC")) return asReceived;
  const timeZone = await paymentTimeZone(organizationId);
  const recordedDay = todayIn(timeZone, now);
  if (receivedDay !== addDays(recordedDay, 1)) return asReceived;
  return { date: storedDay(recordedDay), correction: { receivedDay, recordedDay, timeZone } };
}

export async function recordCorrection(
  { correction }: PhoneDay,
  entry: { organizationId: string; actorUserId: string; actorEmail?: string | null; entityType: "dues_payment" | "contribution" | "payment_report"; entityId: string }
): Promise<void> {
  if (!correction) return;
  await createAuditEvent({ ...entry, action: "payment.phone_date_corrected", metadata: { ...correction, reason: "An app before 1.2.0 sent the day in universal time." } });
}
