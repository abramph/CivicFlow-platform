import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { FinanceError } from "@/lib/finance-errors";
import { getStripeForSchedule } from "./recurring-self-service";
import { logGivingEvent } from "./telemetry";

/**
 * Stopping a recurring gift, whoever asks for it.
 *
 *  - A gift is shown as cancelled only after Stripe has said so. An error is
 *    never taken at face value: the subscription is read again, so an answer
 *    that got lost on the way still counts as a success.
 *  - A renewal that failed and is still being retried, or is about to be
 *    charged, is stopped too. Stripe does that by itself only some time after
 *    the cancellation.
 *  - When Stripe can't confirm it, the gift keeps its status, the request is
 *    kept, and donor and staff see that it is still waiting.
 *  - This touches one gift's own Stripe subscription. The organization's
 *    Unestra plan, membership and dues are separate and never reached here.
 *  - It needs no active plan and no membership: a person must always be able
 *    to stop their own payments.
 */

export type CancelFailure = "account_disconnected" | "not_found_at_stripe" | "stripe_unavailable";
export type StripeCancellation = { confirmed: true; already: boolean } | { confirmed: false; reason: CancelFailure };

const stripeCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Throws when a renewal could still be collected. A bank payment that is
 * already on its way can't be stopped, and is left alone. */
async function stopUnpaidRenewals(stripe: Stripe, options: { stripeAccount: string } | undefined, subscription: string) {
  for (const status of ["open", "draft"] as const) {
    const { data } = await stripe.invoices.list({ subscription, status, limit: 100, expand: ["data.payment_intent"] }, options);
    for (const invoice of data) {
      if (!invoice.id || (invoice.payment_intent as Stripe.PaymentIntent | null)?.status === "processing") continue;
      try {
        if (status === "open") await stripe.invoices.voidInvoice(invoice.id, {}, options);
        else await stripe.invoices.update(invoice.id, { auto_advance: false }, options);
      } catch (error) {
        const now = await stripe.invoices.retrieve(invoice.id, {}, options);
        if (now.status !== "paid" && now.status !== "void" && now.status !== "uncollectible") throw error;
      }
    }
  }
}

export async function cancelAtStripe(schedule: {
  stripeConnectedAccountId: string | null;
  providerSubscriptionId: string | null;
}): Promise<StripeCancellation> {
  const id = schedule.providerSubscriptionId;
  if (!id) return { confirmed: false, reason: "not_found_at_stripe" };
  try {
    const { stripe, stripeAccountOptions } = await getStripeForSchedule(schedule);
    let status: string | null = null;
    try {
      status = (await stripe.subscriptions.cancel(id, stripeAccountOptions)).status;
    } catch {
      // Read it back below.
    }
    const already = status !== "canceled";
    if (already) status = (await stripe.subscriptions.retrieve(id, stripeAccountOptions)).status;
    if (status !== "canceled") return { confirmed: false, reason: "stripe_unavailable" };
    await stopUnpaidRenewals(stripe, stripeAccountOptions, id);
    return { confirmed: true, already };
  } catch (error) {
    const code = stripeCode(error);
    if (code === "account_invalid") return { confirmed: false, reason: "account_disconnected" };
    // Not proof that it stopped: it can mean the wrong account or mode.
    if (code === "resource_missing") return { confirmed: false, reason: "not_found_at_stripe" };
    return { confirmed: false, reason: "stripe_unavailable" };
  }
}

function notConfirmedMessage(reason: CancelFailure, organizationName: string): string {
  return reason === "stripe_unavailable"
    ? "This recurring gift is NOT cancelled yet: the payment provider did not confirm it. Please try again in a few minutes."
    : `This recurring gift is NOT cancelled yet: Unestra can't reach it in ${organizationName}'s payment account. ${organizationName} has to stop it there. Your request is saved.`;
}

const GIFT = "recurring_contribution_schedule";

async function audit(schedule: { id: string; organizationId: string }, actor: CancelActor, action: string, metadata: Record<string, string | boolean | null>) {
  const { createAuditEvent } = await import("@/lib/audit");
  await createAuditEvent({
    organizationId: schedule.organizationId,
    actorUserId: actor.userId,
    actorEmail: actor.email ?? null,
    action,
    entityType: GIFT,
    entityId: schedule.id,
    metadata: { by: actor.kind, ...metadata },
  });
}

export interface CancelActor {
  kind: "donor" | "staff";
  userId: string;
  email?: string | null;
}

/** The caller has already checked that a staff actor may manage recurring gifts. */
export async function cancelRecurringGift(input: { organizationId: string; scheduleId: string; actor: CancelActor; reason?: string | null }) {
  const { organizationId, actor } = input;
  const schedule = await prisma.recurringContributionSchedule.findFirst({
    where: { id: input.scheduleId, organizationId, ...(actor.kind === "donor" ? { contributorUserId: actor.userId } : {}) },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } }, contributorUser: { select: { email: true } } },
  });
  if (!schedule) throw new FinanceError("Recurring schedule not found.", 404);
  if (schedule.status === "CANCELLED") return schedule;
  if (schedule.status === "COMPLETED") throw new FinanceError("This recurring gift has already ended.", 409);
  if (schedule.status === "PENDING_SETUP") throw new FinanceError("This recurring gift was never set up, so there is nothing to cancel.", 409);

  const result = await cancelAtStripe(schedule);
  if (!result.confirmed) {
    logGivingEvent("GIVING_RECURRING_CANCEL_FAILED", { organizationId, scheduleId: schedule.id, reason: result.reason });
    await audit(schedule, actor, "giving.recurring_cancel_failed", { reason: result.reason });
    throw new FinanceError(notConfirmedMessage(result.reason, schedule.organization.name), 503);
  }

  // Of several requests, and Stripe's own notice, one finishes the work. A
  // row that the notice already closed has no reason recorded yet.
  const now = new Date();
  const reason = input.reason ?? (actor.kind === "staff" ? "cancelled_by_staff" : "not_given");
  const finished = await prisma.recurringContributionSchedule.updateMany({
    where: { id: schedule.id, OR: [{ status: { not: "CANCELLED" } }, { cancelReason: null }] },
    data: { status: "CANCELLED", cancelledAt: now, cancelReason: reason, nextContributionDate: null },
  });
  if (finished.count === 1) {
    logGivingEvent("GIVING_RECURRING_CANCELLED", { organizationId, scheduleId: schedule.id });
    await audit(schedule, actor, "giving.recurring_cancelled", { reason, via: actor.kind === "donor" ? "self_service" : "staff", alreadyCancelledAtProvider: result.already });
    await confirmByEmail(schedule, actor);
  }
  return { ...schedule, status: "CANCELLED" as const, cancelledAt: now, cancelReason: reason, nextContributionDate: null };
}

async function confirmByEmail(
  schedule: { fund: { name: string }; organization: { name: string }; contributorUser: { email: string | null } },
  actor: CancelActor
) {
  if (!schedule.contributorUser.email) return;
  try {
    const { sendEmail } = await import("@/lib/mail");
    await sendEmail({
      to: schedule.contributorUser.email,
      subject: "Your recurring contribution is cancelled",
      text: [
        `Your recurring contribution to ${schedule.fund.name} (${schedule.organization.name}) is cancelled${actor.kind === "staff" ? ` by ${schedule.organization.name}` : ""}. No future contribution will be collected.`,
        "A payment that had already started may still go through.",
        "Your membership and dues are not affected, and your giving history is kept.",
      ].join("\n"),
    });
  } catch {
    // The gift is cancelled whether or not the e-mail goes out.
  }
}

/** Gifts someone asked to stop that Stripe hasn't confirmed, with when they asked. */
export async function pendingCancellations(scheduleIds: string[]): Promise<Map<string, Date>> {
  if (scheduleIds.length === 0) return new Map();
  const latest = await prisma.auditEvent.findMany({
    where: { resource: GIFT, resourceId: { in: scheduleIds }, action: { startsWith: "giving.recurring_" }, NOT: { action: "giving.recurring_payment_failed" } },
    orderBy: { createdAt: "desc" },
    distinct: ["resourceId"],
    select: { resourceId: true, action: true, createdAt: true },
  });
  return new Map(latest.filter((e) => e.action === "giving.recurring_cancel_failed").map((e) => [e.resourceId!, e.createdAt]));
}

const LIVE = { notIn: ["PENDING_SETUP" as const, "CANCELLED" as const, "COMPLETED" as const] };

/** Every recurring gift of one person, in any organization, also ones they have left. */
export async function listGiftsOfPerson(userId: string) {
  const rows = await prisma.recurringContributionSchedule.findMany({
    where: { contributorUserId: userId, status: { not: "PENDING_SETUP" } },
    orderBy: { createdAt: "desc" },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } } },
  });
  const pending = await pendingCancellations(rows.filter((r) => r.status !== "CANCELLED").map((r) => r.id));
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organization.name,
    fundName: row.fund.name,
    amount: Number(row.amount),
    frequency: row.frequency,
    status: row.status,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancellationRequestedAt: pending.get(row.id)?.toISOString() ?? null,
  }));
}

/** For staff: the organization's running gifts, the ones waiting to be stopped first. */
export async function listRunningGifts(organizationId: string) {
  const rows = await prisma.recurringContributionSchedule.findMany({
    where: { organizationId, status: LIVE },
    orderBy: { createdAt: "desc" },
    include: { fund: { select: { name: true } }, contributorUser: { select: { displayName: true, email: true } } },
    take: 500,
  });
  const pending = await pendingCancellations(rows.map((r) => r.id));
  return rows
    .map((row) => ({
      id: row.id,
      donor: row.contributorUser.displayName ?? row.contributorUser.email,
      fundName: row.fund.name,
      amount: Number(row.amount),
      frequency: row.frequency,
      status: row.status,
      cancellationRequestedAt: pending.get(row.id)?.toISOString() ?? null,
    }))
    .sort((a, b) => Number(Boolean(b.cancellationRequestedAt)) - Number(Boolean(a.cancellationRequestedAt)));
}
