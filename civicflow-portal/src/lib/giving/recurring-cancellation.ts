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
 *  - The request is on record before Stripe is asked. When Stripe can't
 *    confirm it, or the work is cut off halfway, the gift isn't closed, and
 *    donor and staff see that it is still waiting.
 *  - This touches one gift's own Stripe subscription. The organization's
 *    Unestra plan, membership and dues are separate and never reached here.
 *  - It needs no active plan and no membership: a person must always be able
 *    to stop their own payments.
 */

export type CancelFailure = "account_disconnected" | "not_found_at_stripe" | "stripe_unavailable";
export type StripeCancellation = { confirmed: true; already: boolean } | { confirmed: false; reason: CancelFailure };

/** Over for good at Stripe: nothing more is collected. */
const ENDED = ["canceled", "incomplete_expired"];

const stripeCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Throws when a renewal could still be collected. A bank payment that is
 * already on its way can't be stopped, and is left alone. */
async function stopUnpaidRenewals(stripe: Stripe, options: { stripeAccount: string } | undefined, subscription: string) {
  // Drafts first: one that is finalised meanwhile then shows up among the open ones.
  for (const status of ["draft", "open"] as const) {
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

/** For account deletion: stops renewal invoices still being retried for a
 *  subscription that is now cancelled. Throws if one can't be stopped. */
export async function stopUnpaidRenewalsOf(schedule: { stripeConnectedAccountId: string | null; providerSubscriptionId: string }) {
  const { stripe, stripeAccountOptions } = await getStripeForSchedule(schedule);
  await stopUnpaidRenewals(stripe, stripeAccountOptions, schedule.providerSubscriptionId);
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
    if (!status || !ENDED.includes(status)) return { confirmed: false, reason: "stripe_unavailable" };
    await stopUnpaidRenewals(stripe, stripeAccountOptions, id);
    return { confirmed: true, already };
  } catch (error) {
    return { confirmed: false, reason: failureOf(error) };
  }
}

function failureOf(error: unknown): CancelFailure {
  const code = stripeCode(error);
  if (code === "account_invalid") return "account_disconnected";
  // Not proof that it stopped: it can mean the wrong account or mode.
  if (code === "resource_missing") return "not_found_at_stripe";
  return "stripe_unavailable";
}

/**
 * A gift that Unestra still shows as "being set up" can already be running at
 * Stripe, when the notice about it got lost. Finds it by the gift's own id,
 * links it, and closes payment pages that are still open.
 */
export async function findUnlinkedSubscription(schedule: { id: string; organizationId: string; contributorUserId: string; status: string }) {
  const own = { organizationId: schedule.organizationId, userId: schedule.contributorUserId };
  const [connected, platform] = await Promise.all([
    prisma.organizationMemberStripeCustomer.findMany({ where: own, select: { stripeCustomerId: true, stripeConnectedAccountId: true } }),
    // From before connected accounts.
    prisma.givingCustomer.findMany({ where: own, select: { stripeCustomerId: true } }),
  ]);
  const customers = [...connected, ...platform.map((row) => ({ ...row, stripeConnectedAccountId: null }))];
  // An account that can't be reached must not hide a gift in another one.
  let failure: CancelFailure | null = null;
  for (const { stripeCustomerId: customer, stripeConnectedAccountId } of customers) {
    try {
      const { stripe, stripeAccountOptions } = await getStripeForSchedule({ stripeConnectedAccountId });
      const pages = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 }, stripeAccountOptions);
      for (const page of pages.data) {
        // If it is finished at this very moment, the list below has it.
        if (page.metadata?.scheduleId === schedule.id) await stripe.checkout.sessions.expire(page.id, {}, stripeAccountOptions).catch(() => null);
      }
      const { data } = await stripe.subscriptions.list({ customer, status: "all", limit: 100 }, stripeAccountOptions);
      const own = data.filter((item) => item.metadata?.scheduleId === schedule.id);
      const found = own.find((item) => !ENDED.includes(item.status)) ?? (schedule.status === "PENDING_SETUP" ? own[0] : undefined);
      if (!found) continue;
      const link = {
        providerSubscriptionId: found.id,
        providerCustomerId: customer,
        stripeConnectedAccountId,
        ...(stripeConnectedAccountId ? { providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT" as const } : {}),
      };
      // From here on it is an ordinary running gift, also if stopping it fails.
      // Another request may have closed it a moment ago, having found nothing;
      // one that has linked it is already stopping it.
      await prisma.recurringContributionSchedule.updateMany({
        where: { id: schedule.id, providerSubscriptionId: null, status: { in: ["PENDING_SETUP", "CANCELLED"] } },
        data: { ...link, status: "ACTIVE", cancelledAt: null, cancelReason: null },
      });
      return { link };
    } catch (error) {
      const reason = failureOf(error);
      if (failure !== "stripe_unavailable") failure = reason;
    }
  }
  return { failure };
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
export async function cancelRecurringGift(input: { organizationId: string; scheduleId: string; actor: CancelActor; reason?: string | null; alreadyOnRecord?: boolean }) {
  const { organizationId, actor } = input;
  let schedule = await prisma.recurringContributionSchedule.findFirst({
    where: { id: input.scheduleId, organizationId, ...(actor.kind === "donor" ? { contributorUserId: actor.userId } : {}) },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } }, contributorUser: { select: { email: true } } },
  });
  if (!schedule) throw new FinanceError("Recurring schedule not found.", 404);
  // Closed by Stripe's notice only, without a reason: there may still be an
  // unpaid renewal to stop, so it goes on below. Otherwise it is over, unless
  // Stripe says that it is running after all.
  if (schedule.status === "CANCELLED" && (schedule.cancelReason || !schedule.providerSubscriptionId)) {
    const link = await runningAfterAll(schedule).catch(() => {
      throw new FinanceError("This recurring gift is cancelled in Unestra, but we couldn't check that with the payment provider just now. Please try again in a few minutes.", 503);
    });
    if (!link) return schedule;
    await reopen(schedule, link);
    schedule = { ...schedule, ...link, status: "ACTIVE" };
  }
  if (schedule.status === "COMPLETED") throw new FinanceError("This recurring gift has already ended.", 409);
  const reason = input.reason ?? (actor.kind === "staff" ? "cancelled_by_staff" : "not_given");

  // First of all, so that Stripe's notice or a restart can't hide it.
  if (!input.alreadyOnRecord) await audit(schedule, actor, "giving.recurring_cancel_requested", { reason });

  let result: StripeCancellation | null = null;
  if (schedule.status === "PENDING_SETUP" && !schedule.providerSubscriptionId) {
    const setup = await findUnlinkedSubscription(schedule);
    if (setup.link) schedule = { ...schedule, ...setup.link };
    else if (setup.failure) result = { confirmed: false, reason: setup.failure };
    else {
      // Nothing is charging. Closed here, so that a payment page finished
      // later is stopped when its notice arrives.
      const closed = await prisma.recurringContributionSchedule.updateMany({
        // Not if the notice has just linked a subscription to it.
        where: { id: schedule.id, status: "PENDING_SETUP", providerSubscriptionId: null },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
      });
      if (closed.count === 0) throw new FinanceError("This recurring gift has just changed. Reload and try again.", 409);
      await audit(schedule, actor, "giving.recurring_cancelled", { reason, via: "setup_not_finished" });
      return { ...schedule, status: "CANCELLED" as const, cancelReason: reason };
    }
  }

  result ??= await cancelAtStripe(schedule);
  if (!result.confirmed) {
    // Another request, or Stripe's notice, may have finished it meanwhile.
    const now = await prisma.recurringContributionSchedule.findFirst({ where: { id: schedule.id, status: "CANCELLED", cancelReason: { not: null } } });
    if (now) return { ...schedule, ...now };
    logGivingEvent("GIVING_RECURRING_CANCEL_FAILED", { organizationId, scheduleId: schedule.id, reason: result.reason });
    await audit(schedule, actor, "giving.recurring_cancel_failed", { reason: result.reason });
    const name = schedule.organization.name;
    const message =
      schedule.status === "PENDING_SETUP" && !schedule.providerSubscriptionId && result.reason !== "stripe_unavailable"
        ? `This recurring gift is NOT closed yet: its set-up wasn't finished, and Unestra can't check an earlier payment account of ${name}. Please ask ${name} to check that nothing is running there. Your request is saved.`
        : notConfirmedMessage(result.reason, name);
    throw new FinanceError(message, 503);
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

interface GiftLink {
  providerSubscriptionId: string;
  providerCustomerId?: string | null;
  stripeConnectedAccountId?: string | null;
  providerAccountContext?: "CONNECTED_ACCOUNT_PAYMENT";
}
interface ClosedGift {
  id: string;
  organizationId: string;
  contributorUserId: string;
  status: string;
  providerSubscriptionId: string | null;
  stripeConnectedAccountId: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
}

/** For a gift Unestra has closed: its subscription, if Stripe still runs it. */
async function runningAfterAll(schedule: ClosedGift): Promise<GiftLink | null> {
  if (!schedule.providerSubscriptionId) {
    const { link, failure } = await findUnlinkedSubscription(schedule);
    if (failure) throw new Error(failure);
    return link ?? null;
  }
  const { stripe, stripeAccountOptions } = await getStripeForSchedule(schedule);
  const { status } = await stripe.subscriptions.retrieve(schedule.providerSubscriptionId, stripeAccountOptions);
  return ENDED.includes(status) ? null : { providerSubscriptionId: schedule.providerSubscriptionId };
}

/** Shown as running again until Stripe has stopped it. False if someone else changed it first. */
async function reopen(schedule: ClosedGift, link: GiftLink) {
  const { count } = await prisma.recurringContributionSchedule.updateMany({
    where: { id: schedule.id, status: "CANCELLED", cancelledAt: schedule.cancelledAt },
    data: { ...link, status: "ACTIVE", cancelledAt: null, cancelReason: null },
  });
  return count === 1;
}

/**
 * A gift that was closed here is charging at Stripe, for example because its
 * payment page was finished later. Stops it in the name of whoever asked. If
 * that can't be confirmed, the gift stays visible as waiting, the donor is
 * told, and the error goes on, so that Stripe's notice is delivered again.
 */
export async function stopClosedGift(schedule: ClosedGift, link: GiftLink) {
  const asked = await lastRequest(schedule.id);
  const actor: CancelActor = asked?.actor ?? { kind: "donor", userId: schedule.contributorUserId };
  const reason = asked?.reason ?? schedule.cancelReason ?? "late_setup";
  // Before it is reopened, so that a restart in between can't hide it.
  await audit(schedule, actor, "giving.recurring_cancel_requested", { reason, via: "running_after_cancellation" });
  if (!(await reopen(schedule, link))) return;
  try {
    await cancelRecurringGift({ organizationId: schedule.organizationId, scheduleId: schedule.id, actor, reason, alreadyOnRecord: true });
  } catch (error) {
    await tellStillRunning(schedule.id);
    throw error;
  }
}

/** After a notice about a gift: stops it if someone asked for that and it
 * isn't done, also when an earlier delivery of the notice reopened it and then
 * failed; and if it is closed here but still runs. */
export async function stopIfStillRunning(scheduleId: string) {
  if (await finishIfWaiting(scheduleId)) return;
  const schedule = await prisma.recurringContributionSchedule.findUnique({ where: { id: scheduleId } });
  if (schedule?.status !== "CANCELLED" || !schedule.providerSubscriptionId) return;
  const link = await runningAfterAll(schedule);
  if (link) await stopClosedGift(schedule, link);
}

/** Finishes a request that is still waiting, if there is one. Throws when
 * Stripe doesn't confirm it. Returns whether there was one. */
export async function finishIfWaiting(scheduleId: string) {
  const schedule = await prisma.recurringContributionSchedule.findUnique({ where: { id: scheduleId } });
  if (!schedule || !(await pendingCancellations([schedule])).has(schedule.id)) return false;
  await finishWaitingCancellation(schedule);
  return true;
}

/**
 * Stripe's notice arrived while someone's request was still waiting: does the
 * rest of the work (unpaid renewals, confirmation) in their name. If that
 * fails, the request stays on record as not confirmed and the error goes on.
 */
async function finishWaitingCancellation(schedule: { id: string; organizationId: string }) {
  const asked = await lastRequest(schedule.id);
  if (!asked) return;
  await cancelRecurringGift({ organizationId: schedule.organizationId, scheduleId: schedule.id, ...asked, alreadyOnRecord: true });
}

async function lastRequest(scheduleId: string): Promise<{ actor: CancelActor; reason?: string } | null> {
  const request = await prisma.auditEvent.findFirst({
    where: { resource: GIFT, resourceId: scheduleId, action: "giving.recurring_cancel_requested" },
    orderBy: { createdAt: "desc" },
    select: { actorId: true, actorEmail: true, after: true },
  });
  if (!request?.actorId) return null;
  const asked = request.after as { by?: string; reason?: string } | null;
  return { actor: { kind: asked?.by === "staff" ? "staff" : "donor", userId: request.actorId, email: request.actorEmail }, reason: asked?.reason };
}

async function tellStillRunning(scheduleId: string) {
  try {
    const gift = await prisma.recurringContributionSchedule.findUnique({
      where: { id: scheduleId },
      select: { fund: { select: { name: true } }, organization: { select: { name: true } }, contributorUser: { select: { email: true } } },
    });
    if (!gift?.contributorUser.email) return;
    const { sendEmail } = await import("@/lib/mail");
    await sendEmail({
      to: gift.contributorUser.email,
      subject: "Your recurring contribution is not stopped yet",
      text: [
        `Your recurring contribution to ${gift.fund.name} (${gift.organization.name}) was cancelled, but it is still running at the payment provider. This can happen when its payment page was completed after the cancellation.`,
        "Your request to stop it is saved. You can try again under Your recurring gifts in Unestra, or ask the organization to stop it.",
      ].join("\n"),
    });
  } catch {
    // It also shows as waiting to the donor and to staff.
  }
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

const REQUESTS = ["giving.recurring_cancel_requested", "giving.recurring_cancel_failed"];

/** Gifts someone asked to stop where that isn't finished, with when they asked.
 * A gift closed by Stripe's notice alone has no reason, and still counts: an
 * unpaid renewal may be open. */
export async function pendingCancellations(gifts: { id: string; status: string; cancelReason: string | null }[]): Promise<Map<string, Date>> {
  const open = gifts.filter((gift) => gift.status !== "CANCELLED" || !gift.cancelReason);
  const waiting = new Map<string, Date>();
  if (open.length === 0) return waiting;
  const events = await prisma.auditEvent.findMany({
    where: { resource: GIFT, resourceId: { in: open.map((gift) => gift.id) }, action: { in: [...REQUESTS, "giving.recurring_cancelled"] } },
    orderBy: { createdAt: "desc" },
    select: { resourceId: true, action: true, createdAt: true },
  });
  for (const gift of open) {
    // "Cancelled" ends a request only if the gift runs again since. On a gift
    // without a reason it comes from Stripe's notice, which finishes nothing.
    const latest = events.find((event) => event.resourceId === gift.id && (gift.status !== "CANCELLED" || REQUESTS.includes(event.action)));
    if (latest && REQUESTS.includes(latest.action)) waiting.set(gift.id, latest.createdAt);
  }
  return waiting;
}

const RUNNING = { notIn: ["PENDING_SETUP" as const, "CANCELLED" as const, "COMPLETED" as const] };

/** Every recurring gift of one person, in any organization, also ones they have left. */
export async function listGiftsOfPerson(userId: string) {
  const rows = await prisma.recurringContributionSchedule.findMany({
    where: { contributorUserId: userId },
    orderBy: { createdAt: "desc" },
    include: { fund: { select: { name: true } }, organization: { select: { name: true } } },
  });
  const pending = await pendingCancellations(rows);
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

/** For staff: first the gifts waiting to be stopped (never cut off), then the
 * newest running ones, then the newest whose setup isn't finished. */
export async function listRunningGifts(organizationId: string) {
  const asked = await prisma.auditEvent.findMany({
    where: { organizationId, resource: GIFT, action: { in: REQUESTS } },
    distinct: ["resourceId"],
    select: { resourceId: true },
  });
  const askedIds = asked.map((event) => event.resourceId!);
  const include = {
    fund: { select: { name: true } },
    member: { select: { firstName: true, lastName: true } },
    contributorUser: { select: { displayName: true, email: true } },
  };
  const others = (status: "PENDING_SETUP" | typeof RUNNING, take: number) =>
    prisma.recurringContributionSchedule.findMany({
      where: { organizationId, status, id: { notIn: askedIds } },
      orderBy: { createdAt: "desc" },
      include,
      take,
    });
  const [asking, running, unfinished] = await Promise.all([
    prisma.recurringContributionSchedule.findMany({ where: { organizationId, id: { in: askedIds } }, include }),
    others(RUNNING, 500),
    others("PENDING_SETUP", 100),
  ]);
  const pending = await pendingCancellations(asking);
  const over = (status: string) => status === "CANCELLED" || status === "COMPLETED";
  return [...asking.filter((row) => pending.has(row.id) || !over(row.status)), ...running, ...unfinished]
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
