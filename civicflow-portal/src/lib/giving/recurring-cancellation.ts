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

/**
 * A gift that Unestra still shows as "being set up" can already be running at
 * Stripe, when the notice about it got lost. Finds it by the gift's own id,
 * links it, and closes payment pages that are still open.
 */
async function findUnlinkedSubscription(schedule: { id: string; organizationId: string; contributorUserId: string }) {
  const customers = await prisma.organizationMemberStripeCustomer.findMany({
    where: { organizationId: schedule.organizationId, userId: schedule.contributorUserId },
    select: { stripeCustomerId: true, stripeConnectedAccountId: true },
  });
  try {
    for (const { stripeCustomerId: customer, stripeConnectedAccountId } of customers) {
      const { stripe, stripeAccountOptions } = await getStripeForSchedule({ stripeConnectedAccountId });
      const pages = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 }, stripeAccountOptions);
      for (const page of pages.data) {
        // If it is finished at this very moment, the list below has it.
        if (page.metadata?.scheduleId === schedule.id) await stripe.checkout.sessions.expire(page.id, {}, stripeAccountOptions).catch(() => null);
      }
      const { data } = await stripe.subscriptions.list({ customer, status: "all", limit: 100 }, stripeAccountOptions);
      const found = data.find((item) => item.metadata?.scheduleId === schedule.id);
      if (!found) continue;
      const link = { providerSubscriptionId: found.id, providerCustomerId: customer, stripeConnectedAccountId, providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT" as const };
      await prisma.recurringContributionSchedule.update({ where: { id: schedule.id }, data: link });
      // From here on it is an ordinary running gift, also if stopping it fails.
      await prisma.recurringContributionSchedule.updateMany({ where: { id: schedule.id, status: "PENDING_SETUP" }, data: { status: "ACTIVE" } });
      return link;
    }
    return null;
  } catch {
    return "unknown" as const;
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
  let schedule = await prisma.recurringContributionSchedule.findFirst({
    where: { id: input.scheduleId, organizationId, ...(actor.kind === "donor" ? { contributorUserId: actor.userId } : {}) },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } }, contributorUser: { select: { email: true } } },
  });
  if (!schedule) throw new FinanceError("Recurring schedule not found.", 404);
  // Closed by Stripe's notice only, without a reason: there may still be an
  // unpaid renewal to stop, so it goes on below.
  if (schedule.status === "CANCELLED" && (schedule.cancelReason || !schedule.providerSubscriptionId)) return schedule;
  if (schedule.status === "COMPLETED") throw new FinanceError("This recurring gift has already ended.", 409);
  const reason = input.reason ?? (actor.kind === "staff" ? "cancelled_by_staff" : "not_given");

  let result: StripeCancellation | null = null;
  if (schedule.status === "PENDING_SETUP") {
    const setup = await findUnlinkedSubscription(schedule);
    if (setup === "unknown") result = { confirmed: false, reason: "stripe_unavailable" };
    else if (setup) schedule = { ...schedule, ...setup };
    else {
      // Nothing is charging. Closed here, so that a payment page finished
      // later is stopped when its notice arrives.
      const closed = await prisma.recurringContributionSchedule.updateMany({
        where: { id: schedule.id, status: "PENDING_SETUP" },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
      });
      if (closed.count === 0) throw new FinanceError("This recurring gift has just changed. Reload and try again.", 409);
      await audit(schedule, actor, "giving.recurring_cancelled", { reason, via: "setup_not_finished" });
      return { ...schedule, status: "CANCELLED" as const, cancelReason: reason };
    }
  }

  result ??= await cancelAtStripe(schedule);
  if (!result.confirmed) {
    logGivingEvent("GIVING_RECURRING_CANCEL_FAILED", { organizationId, scheduleId: schedule.id, reason: result.reason });
    await audit(schedule, actor, "giving.recurring_cancel_failed", { reason: result.reason });
    throw new FinanceError(notConfirmedMessage(result.reason, schedule.organization.name), 503);
  }

  // Of several requests, and Stripe's own notice, one finishes the work. A
  // row that the notice already closed has no reason recorded yet.
  const now = new Date();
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

/**
 * Stripe's notice that a gift ended arrived while someone's request was still
 * waiting: does the rest of the work (unpaid renewals, confirmation) in their
 * name. If that fails, the request stays on record as not confirmed.
 */
export async function finishWaitingCancellation(schedule: { id: string; organizationId: string }) {
  if (!(await pendingCancellations([schedule.id])).has(schedule.id)) return;
  const request = await prisma.auditEvent.findFirst({
    where: { resource: GIFT, resourceId: schedule.id, action: "giving.recurring_cancel_failed" },
    orderBy: { createdAt: "desc" },
    select: { actorId: true, actorEmail: true, after: true },
  });
  if (!request?.actorId) return;
  const kind = (request.after as { by?: string } | null)?.by === "staff" ? "staff" : "donor";
  await cancelRecurringGift({ ...schedule, scheduleId: schedule.id, actor: { kind, userId: request.actorId, email: request.actorEmail } }).catch(() => null);
}

/** A payment page was finished after its gift had been cancelled, which starts
 * a new subscription. Stops it; if Stripe doesn't confirm, the gift is shown
 * as running again, with the request still waiting. */
export async function stopLateSetup(schedule: { id: string; organizationId: string; contributorUserId: string; stripeConnectedAccountId: string | null; providerSubscriptionId: string | null }) {
  const result = await cancelAtStripe(schedule);
  if (result.confirmed) return;
  await prisma.recurringContributionSchedule.update({ where: { id: schedule.id }, data: { status: "ACTIVE", cancelledAt: null, cancelReason: null } });
  await audit(schedule, { kind: "donor", userId: schedule.contributorUserId }, "giving.recurring_cancel_failed", { reason: result.reason, via: "late_setup" });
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
    where: { resource: GIFT, resourceId: { in: scheduleIds }, action: { in: ["giving.recurring_cancel_failed", "giving.recurring_cancelled"] } },
    orderBy: { createdAt: "desc" },
    distinct: ["resourceId"],
    select: { resourceId: true, action: true, createdAt: true },
  });
  return new Map(latest.filter((e) => e.action === "giving.recurring_cancel_failed").map((e) => [e.resourceId!, e.createdAt]));
}

const LIVE = { notIn: ["CANCELLED" as const, "COMPLETED" as const] };

/** Every recurring gift of one person, in any organization, also ones they have left. */
export async function listGiftsOfPerson(userId: string) {
  const rows = await prisma.recurringContributionSchedule.findMany({
    where: { contributorUserId: userId },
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

/** For staff: the organization's running gifts, the ones waiting to be stopped
 * first, then the newest. Waiting ones are never cut off. */
export async function listRunningGifts(organizationId: string) {
  const asked = await prisma.auditEvent.findMany({
    where: { organizationId, resource: GIFT, action: "giving.recurring_cancel_failed" },
    distinct: ["resourceId"],
    select: { resourceId: true },
  });
  const askedIds = asked.map((event) => event.resourceId!);
  const include = {
    fund: { select: { name: true } },
    member: { select: { firstName: true, lastName: true } },
    contributorUser: { select: { displayName: true, email: true } },
  };
  const [first, rest] = await Promise.all([
    prisma.recurringContributionSchedule.findMany({ where: { organizationId, status: LIVE, id: { in: askedIds } }, include }),
    prisma.recurringContributionSchedule.findMany({
      where: { organizationId, status: LIVE, id: { notIn: askedIds } },
      orderBy: { createdAt: "desc" },
      include,
      take: 500,
    }),
  ]);
  const rows = [...first, ...rest];
  const pending = await pendingCancellations(rows.map((r) => r.id));
  return rows
    .map((row) => ({
      id: row.id,
      // The member's name also helps when the account behind it was deleted.
      donor: (row.member ? `${row.member.firstName} ${row.member.lastName}`.trim() : "") || (row.contributorUser.displayName ?? row.contributorUser.email),
      fundName: row.fund.name,
      amount: Number(row.amount),
      frequency: row.frequency,
      status: row.status,
      cancellationRequestedAt: pending.get(row.id)?.toISOString() ?? null,
    }))
    .sort((a, b) => Number(Boolean(b.cancellationRequestedAt)) - Number(Boolean(a.cancellationRequestedAt)));
}
