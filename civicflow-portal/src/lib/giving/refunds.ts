import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { calendarDay, storedDay, storedDayOf, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";
import { FinanceError } from "@/lib/finance-errors";
import { ensureGivingRecordsAccessible } from "./module";
import { logGivingEvent } from "./telemetry";

/**
 * CORE-GIVE-K — refunds (§34), disputes (§35), and controlled adjustments
 * (§100). THE RULES:
 *  - `amount` is immutable forever; a refund records provider-confirmed
 *    refund state alongside it and reports subtract;
 *  - a row is marked refunded ONLY from provider truth: the synchronous
 *    Stripe response when already `succeeded`, otherwise the
 *    charge.refunded webhook;
 *  - idempotency is keyed on Stripe's own `refund.id` via a UNIQUE
 *    constraint on ContributionRefundEvent.providerRefundId — never on
 *    equality against the single most-recently-applied id (that scheme
 *    silently dropped a second, genuinely different partial refund whose
 *    identity happened to collide with the first, discovered 2026-08 and
 *    reproduced live against a real Stripe test-mode charge). `charge.id`
 *    is NEVER an acceptable refund identity fallback — it's shared by every
 *    refund on that charge, so it can never distinguish them;
 *  - a refund sets its amount aside before Stripe is asked (a
 *    ContributionRefundEvent row that is still open), under a lock on the
 *    gift, so the same money can't be sent back twice. Open rows are never
 *    counted as refunded: only a `succeeded` one is;
 *  - a refund the bank rejects later is taken off again and audited;
 *  - adjustments never touch money fields — fund reclassification and
 *    attribution correction only, with a permanent before/after trail;
 *  - disputed rows are never hidden or removed.
 */

/**
 * Open rows of ContributionRefundEvent. Their providerRefundId is not yet the
 * plain Stripe id ("request:<uuid>", then "pending:<re_…>"), so that a version
 * of this code that doesn't know them still records the refund when it succeeds.
 */
const OPEN_STATUSES = ["requested", "pending"];

/** Longer than any request to Stripe can last, its own retries included. */
const SENDING_MS = 10 * 60_000;
/** Without a request key, the same amount again within this time counts as a repeat. */
const REPEAT_MS = 60 * 60_000;

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const toCents = (value: Prisma.Decimal | number | null) => Math.round(Number(value ?? 0) * 100);

type RefundTarget = { id: string; organizationId: string; providerPaymentIntentId: string };

function listRefunds(contribution: RefundTarget, stripe: Stripe, account: { stripeAccount: string } | undefined) {
  return stripe.refunds.list({ payment_intent: contribution.providerPaymentIntentId, limit: 100 }, account);
}

/** Asks Stripe what became of refunds still open here, in case its notice or its answer never arrived. */
async function settleOpenRefunds(contribution: RefundTarget, stripe: Stripe, account: { stripeAccount: string } | undefined) {
  const open = await prisma.contributionRefundEvent.findMany({
    where: { contributionId: contribution.id, status: { in: OPEN_STATUSES } },
  });
  if (open.length === 0) return;
  // If Stripe can't be asked, the amounts simply stay set aside.
  const refunds = await listRefunds(contribution, stripe, account).catch(() => null);
  if (!refunds) return;
  for (const held of open) {
    const found = refunds.data.find((r) => held.providerRefundId === `pending:${r.id}` || r.metadata?.refundKey === held.id);
    if (found) {
      await applyProviderRefund({
        organizationId: contribution.organizationId,
        providerPaymentIntentId: contribution.providerPaymentIntentId,
        providerRefundId: found.id,
        amountRefundedCents: found.amount,
        status: found.status ?? "unknown",
        source: "stripe_check",
        refundKey: held.id,
        refundedAt: found.created ? new Date(found.created * 1000) : null,
        failureReason: found.failure_reason,
      });
    } else if (held.status === "requested" && !refunds.has_more && Date.now() - held.createdAt.getTime() > SENDING_MS) {
      // Stripe never made it, and nothing can still be on its way.
      await prisma.contributionRefundEvent.deleteMany({ where: { id: held.id, status: "requested" } });
    }
  }
}

export async function issueRefund(input: {
  organizationId: string;
  contributionId: string;
  amount?: number | null;
  reason: string;
  /** Chosen by the caller, once per intended refund. Repeating it gives the first answer again and sends nothing. */
  requestKey?: string | null;
  actorUserId: string;
  actorEmail?: string | null;
}) {
  await ensureGivingRecordsAccessible(input.organizationId);
  const reason = input.reason.trim();
  if (!reason) throw new FinanceError("A reason is required to refund.");

  const contribution = await prisma.contribution.findFirst({
    where: { id: input.contributionId, organizationId: input.organizationId },
  });
  if (!contribution) throw new FinanceError("Contribution not found.", 404);
  if (contribution.voidedAt) throw new FinanceError("A voided contribution cannot be refunded.", 409);
  const { providerPaymentIntentId } = contribution;
  if (!providerPaymentIntentId || contribution.paymentMethod !== "STRIPE") {
    throw new FinanceError("Only provider (card) contributions can be refunded here — a gift that was paid in cash or by check is refunded on its own page, under Contributions.", 409);
  }

  // CONNECT-C (§17/§56): refund against the SAME connected account that
  // owns the original charge, resolved from the contribution's own
  // immutable stripeConnectedAccountId — never from the organization's
  // CURRENT Stripe settings (which may have changed since the charge).
  const stripeAccountOptions =
    contribution.providerAccountContext === "CONNECTED_ACCOUNT_PAYMENT" && contribution.stripeConnectedAccountId
      ? { stripeAccount: contribution.stripeConnectedAccountId }
      : undefined;
  let stripe: Stripe;
  if (stripeAccountOptions) {
    const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
    const accountRow = await prisma.organizationStripeAccount.findUnique({
      where: { stripeAccountId: contribution.stripeConnectedAccountId as string },
      select: { accountMode: true },
    });
    stripe = await getStripeForMode((accountRow?.accountMode as "test" | "live") ?? "live");
  } else {
    const { getStripe } = await import("@/lib/stripe");
    stripe = getStripe();
  }
  const target = { id: contribution.id, organizationId: input.organizationId, providerPaymentIntentId };
  await settleOpenRefunds(target, stripe, stripeAccountOptions);

  const { createAuditEvent } = await import("@/lib/audit");
  const askedCents = input.amount != null ? Math.round(input.amount * 100) : null;
  const source = input.requestKey ? `request:${input.requestKey}` : "issue_refund";

  // Set the amount aside before asking Stripe, one request at a time per gift.
  const { row, repeated } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "Contribution" WHERE id = ${contribution.id} FOR UPDATE`;
    const current = await tx.contribution.findUniqueOrThrow({ where: { id: contribution.id } });
    const known = await tx.contributionRefundEvent.findMany({ where: { contributionId: contribution.id } });

    const same = input.requestKey ? known.find((r) => r.source === source) : undefined;
    if (same) {
      if (askedCents !== null && askedCents !== same.amountCents) {
        throw new FinanceError(`This request was already used for a refund of ${dollars(same.amountCents)}. Reload the page and check the gift first.`, 409);
      }
      return { row: same, repeated: true };
    }
    if (!input.requestKey && askedCents !== null) {
      const repeat = known.find(
        (r) => r.amountCents === askedCents && ["requested", "pending", "succeeded"].includes(r.status) && Date.now() - r.createdAt.getTime() < REPEAT_MS
      );
      if (repeat) {
        throw new FinanceError(
          `A refund of ${dollars(askedCents)} for this gift was made less than an hour ago. Reload the page and check it. If you do want a second one, issue it from the reloaded page.`,
          409
        );
      }
    }

    // CONNECT-F (§45): the refundable ceiling is what was actually CHARGED
    // (base + any processing-cost coverage), not just the fund-principal
    // `amount` — otherwise a covered contributor's coverage could never be
    // refunded. Falls back to `amount` on rows with no totalChargedAmount
    // (legacy/manual — identical to pre-CONNECT-F behavior).
    const originalCents = toCents(current.totalChargedAmount ?? current.amount);
    const refundedCents = toCents(current.refundedAmount);
    const openCents = known.filter((r) => OPEN_STATUSES.includes(r.status)).reduce((sum, r) => sum + r.amountCents, 0);
    const remainingCents = originalCents - refundedCents - openCents;
    const amountCents = askedCents ?? remainingCents;
    if (openCents > 0 && (amountCents <= 0 || amountCents > remainingCents)) {
      throw new FinanceError(
        `A refund of ${dollars(openCents)} for this gift is still being processed, so ${dollars(Math.max(0, remainingCents))} can be refunded now. If it stays that way, try again in ten minutes: it is then checked with Stripe first.`,
        409
      );
    }
    if (!(amountCents > 0)) throw new FinanceError("Refund amount must be greater than zero.");
    if (amountCents > remainingCents) {
      throw new FinanceError(
        `Refunds cannot exceed the original amount (${dollars(originalCents)}; ${dollars(refundedCents)} already refunded).`,
        409
      );
    }

    const held = await tx.contributionRefundEvent.create({
      data: {
        organizationId: input.organizationId,
        contributionId: contribution.id,
        providerRefundId: `request:${randomUUID()}`,
        amountCents,
        status: "requested",
        source,
      },
    });
    // Who asked and why, even if no answer ever comes back.
    await createAuditEvent({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail ?? null,
      action: "giving.refund_requested",
      entityType: "contribution",
      entityId: contribution.id,
      metadata: { refundKey: held.id, amountCents, reason },
      tx,
    });
    return { row: held, repeated: false };
  });

  if (repeated) {
    if (row.status === "requested") {
      throw new FinanceError(
        "This refund was already sent to Stripe, but its answer hasn't arrived. Nothing was sent again. Try again in ten minutes: it is then checked with Stripe first.",
        409
      );
    }
    return { providerRefundId: row.providerRefundId.replace(/^pending:/, ""), providerStatus: row.status, marked: row.status === "succeeded" };
  }

  let refund: Stripe.Refund;
  try {
    refund = await stripe.refunds.create(
      {
        payment_intent: providerPaymentIntentId,
        amount: row.amountCents,
        metadata: { organizationId: input.organizationId, contributionId: contribution.id, paymentType: "giving-refund", refundKey: row.id },
      },
      { ...stripeAccountOptions, idempotencyKey: `giving-refund:${row.id}` }
    );
  } catch (error) {
    const refused = Number((error as { statusCode?: number } | null)?.statusCode);
    if (refused >= 400 && refused < 500 && refused !== 409 && refused !== 429) {
      // Stripe said no, so nothing was refunded.
      await prisma.contributionRefundEvent.deleteMany({ where: { id: row.id, status: "requested" } });
      throw error;
    }
    // No clear answer. Look for this very refund before deciding.
    const found = await listRefunds(target, stripe, stripeAccountOptions)
      .then((list) => list.data.find((r) => r.metadata?.refundKey === row.id))
      .catch(() => undefined);
    if (!found) {
      throw new FinanceError(
        `Stripe gave no clear answer, so the refund of ${dollars(row.amountCents)} may or may not have been sent. The amount is set aside. Try again in ten minutes: it is then checked with Stripe first, never sent twice.`,
        503
      );
    }
    refund = found;
  }

  // §34: mark ONLY on provider confirmation. Stripe card refunds usually
  // confirm synchronously; anything else waits for a webhook.
  const providerStatus = refund.status ?? "unknown";
  const applied = await applyProviderRefund({
    organizationId: input.organizationId,
    providerPaymentIntentId,
    providerRefundId: refund.id,
    amountRefundedCents: refund.amount,
    status: providerStatus,
    source: "issue_refund_sync",
    refundKey: row.id,
    failureReason: refund.failure_reason,
    refundedAt: refund.created ? new Date(refund.created * 1000) : null,
    reason,
    refundedByUserId: input.actorUserId,
  });
  if (applied !== "APPLIED" && providerStatus !== "failed" && providerStatus !== "canceled") {
    // The webhook records it, or already has: keep the reason and who asked.
    await prisma.contribution.update({
      where: { id: contribution.id },
      data: { refundReason: reason, refundedByUserId: input.actorUserId },
    });
  }

  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail ?? null,
    action: "giving.refund_issued",
    entityType: "contribution",
    entityId: contribution.id,
    metadata: { providerRefundId: refund.id, amountCents: refund.amount, providerStatus, reason },
  });
  return { providerRefundId: refund.id, providerStatus, marked: providerStatus === "succeeded" };
}

/** Provider-truth application for ONE real Stripe refund — called from
 * issueRefund, from the charge.refunded webhook (once per refund on the
 * charge, see the webhook route) and from refund.updated. A refund only moves
 * forward — open, succeeded, failed — so a repeated or late notice changes
 * nothing; a failed one stays on record so that an older "succeeded" notice
 * can't count it afterwards. Idempotent on
 * `providerRefundId` via ContributionRefundEvent's unique constraint: a
 * replay of the same refund.id is a guaranteed no-op regardless of how many
 * OTHER refunds have landed on this contribution since. Never call this with
 * a synthetic/charge-derived id — it must be Stripe's own `refund.id`.
 *
 * Concurrency (launch-audit hardening, 2026-08): the cumulative-total
 * read-then-write is done inside a `SELECT ... FOR UPDATE`-locked
 * transaction, not against an earlier unlocked snapshot. Two DIFFERENT
 * refunds racing on the same contribution (e.g. two close-together webhook
 * deliveries, or a webhook racing issueRefund's synchronous path) would
 * otherwise both read the same prior total and the second commit would
 * silently clobber the first's contribution.refundedAmount, even though
 * both ContributionRefundEvent rows landed correctly — the unique
 * constraint alone only guards against the SAME refund id being applied
 * twice, not this lost-update race between different ids. The row lock
 * makes the second racer wait, then recompute off the first's committed
 * total instead. */
export async function applyProviderRefund(input: {
  organizationId: string;
  providerPaymentIntentId: string;
  providerRefundId: string;
  amountRefundedCents: number;
  /** Stripe's refund.status. Only "succeeded" counts as refunded;
   *  "failed"/"canceled" takes that back; anything else keeps the amount set
   *  aside until a later delivery says how it ended. */
  status: string;
  /** Caller tag for observability only (e.g. "issue_refund_sync",
   *  "charge.refunded") — never used for identity or dedup. */
  source: string;
  /** refund.metadata.refundKey: the row that set this refund's amount aside. */
  refundKey?: string | null;
  failureReason?: string | null;
  /** When Stripe made the refund. Its day is the period the refund counts in. */
  refundedAt?: Date | null;
  reason?: string | null;
  refundedByUserId?: string | null;
}): Promise<"APPLIED" | "DUPLICATE" | "NOT_FOUND" | "NOT_SUCCEEDED" | "FAILED"> {
  const existing = await prisma.contribution.findFirst({
    where: { organizationId: input.organizationId, providerPaymentIntentId: input.providerPaymentIntentId },
    select: { id: true },
  });
  if (!existing) {
    // A refund event that can't be matched to any contribution — never
    // fabricate a financial record for it. Observable, never fatal: the
    // webhook still 200s (nothing to retry).
    logGivingEvent("GIVING_REFUND_UNMATCHED", { organizationId: input.organizationId, source: input.source });
    return "NOT_FOUND";
  }
  const timeZone = await getOrganizationTimeZone(input.organizationId);
  const refundedOn = storedDayOf(input.refundedAt ?? new Date(), timeZone);
  const succeeded = input.status === "succeeded";
  const failed = input.status === "failed" || input.status === "canceled";
  const { createAuditEvent } = await import("@/lib/audit");

  let outcome: "APPLIED" | "DUPLICATE" | "NOT_SUCCEEDED" | "FAILED";
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<
        { id: string; totalChargedAmount: Prisma.Decimal | null; amount: Prisma.Decimal; refundedAmount: Prisma.Decimal | null }[]
      >`SELECT id, "totalChargedAmount", amount, "refundedAmount" FROM "Contribution" WHERE id = ${existing.id} FOR UPDATE`;
      const known = await tx.contributionRefundEvent.findMany({ where: { contributionId: existing.id } });
      const row = known.find((r) => r.providerRefundId === input.providerRefundId);
      const held = known.find(
        (r) => r.providerRefundId === `pending:${input.providerRefundId}` || (r.status === "requested" && r.id === input.refundKey)
      );

      if (row) {
        if (held) {
          // Recorded without knowing which request it answers; join the two.
          await tx.contributionRefundEvent.delete({ where: { id: held.id } });
          await tx.contributionRefundEvent.update({ where: { id: row.id }, data: { source: held.source } });
        }
        if (!(failed && row.status === "succeeded")) return "DUPLICATE";
      } else if (!succeeded && !failed) {
        if (held?.status === "requested") {
          await tx.contributionRefundEvent.update({
            where: { id: held.id },
            data: { providerRefundId: `pending:${input.providerRefundId}`, status: "pending" },
          });
        }
        return "NOT_SUCCEEDED";
      }

      const mine = row ?? held;
      const record = { providerRefundId: input.providerRefundId, amountCents: input.amountRefundedCents, status: input.status, ...(succeeded ? { refundedOn } : {}), ...(row ? { failedOn: storedDayOf(new Date(), timeZone) } : {}) };
      if (mine) await tx.contributionRefundEvent.update({ where: { id: mine.id }, data: record });
      else {
        await tx.contributionRefundEvent.create({
          data: { organizationId: input.organizationId, contributionId: locked.id, source: input.source, ...record },
        });
      }

      const originalCents = toCents(locked.totalChargedAmount ?? locked.amount);
      const priorCents = toCents(locked.refundedAmount);
      if (succeeded) {
        // Financial invariant: 0 <= totalRefunded <= originalAmount, always —
        // clamp even if a malformed/duplicate-in-substance amount reached here.
        const nextCents = Math.min(priorCents + Math.max(0, input.amountRefundedCents), originalCents);
        await tx.contribution.update({
          where: { id: locked.id },
          data: {
            refundedAmount: new Prisma.Decimal((nextCents / 100).toFixed(2)),
            refundedAt: input.refundedAt ?? new Date(),
            providerRefundId: input.providerRefundId,
            ...(input.reason ? { refundReason: input.reason } : {}),
            ...(input.refundedByUserId ? { refundedByUserId: input.refundedByUserId } : {}),
          },
        });
        return "APPLIED";
      }

      let nextCents = priorCents;
      if (row) {
        // It was counted. Add up what is left, because the total may have been
        // clamped; refunds older than this table are in the total only.
        const counted = known.filter((r) => r.status === "succeeded");
        const left = counted.filter((r) => r.id !== row.id).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const sum = (rows: typeof known) => rows.reduce((total, r) => total + r.amountCents, 0);
        nextCents = Math.min(Math.max(0, priorCents - sum(counted)) + sum(left), originalCents);
        await tx.contribution.update({
          where: { id: locked.id },
          data:
            nextCents === 0
              ? { refundedAmount: null, refundedAt: null, providerRefundId: null }
              : {
                  refundedAmount: new Prisma.Decimal((nextCents / 100).toFixed(2)),
                  ...(left[0] ? { refundedAt: left[0].createdAt, providerRefundId: left[0].providerRefundId } : {}),
                },
        });
      }
      await createAuditEvent({
        organizationId: input.organizationId,
        actorUserId: null,
        action: "giving.refund_failed",
        entityType: "contribution",
        entityId: locked.id,
        metadata: {
          providerRefundId: input.providerRefundId,
          amountCents: input.amountRefundedCents,
          providerStatus: input.status,
          failureReason: input.failureReason ?? null,
          refundedCentsBefore: priorCents,
          refundedCentsAfter: nextCents,
        },
        tx,
      });
      return "FAILED";
    });
  } catch (err) {
    // Unique-constraint violation on providerRefundId: this exact Stripe
    // refund was already applied (event replay). A DIFFERENT refund.id on
    // the same charge/contribution is a fresh insert, not a collision.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      logGivingEvent("GIVING_REFUND_DUPLICATE_IGNORED", {
        organizationId: input.organizationId,
        contributionId: existing.id,
        source: input.source,
      });
      return "DUPLICATE";
    }
    throw err;
  }

  const LOG = {
    APPLIED: "GIVING_REFUND_COMPLETED",
    DUPLICATE: "GIVING_REFUND_DUPLICATE_IGNORED",
    NOT_SUCCEEDED: "GIVING_REFUND_NOT_SUCCEEDED",
    FAILED: "GIVING_REFUND_FAILED",
  } as const;
  logGivingEvent(LOG[outcome], {
    organizationId: input.organizationId,
    contributionId: existing.id,
    amountCents: input.amountRefundedCents,
    status: input.status,
    source: input.source,
  });
  return outcome;
}

const DISPUTE_CLOSED = new Set(["won", "lost", "warning_closed"]);

/** §35 — mirror the provider's dispute state; never hide the row. */
export async function applyDisputeStatus(input: {
  organizationId: string;
  providerPaymentIntentId: string;
  disputeStatus: string;
  /** When Stripe reported this. A lost dispute counts in the period of that day. */
  at?: Date | null;
}): Promise<"APPLIED" | "NOT_FOUND"> {
  const contribution = await prisma.contribution.findFirst({
    where: { organizationId: input.organizationId, providerPaymentIntentId: input.providerPaymentIntentId },
    select: { id: true, providerDisputeStatus: true },
  });
  if (!contribution) return "NOT_FOUND";
  // A late notice that the dispute was opened must not reopen a decided one.
  if (DISPUTE_CLOSED.has(contribution.providerDisputeStatus ?? "") && !DISPUTE_CLOSED.has(input.disputeStatus)) return "APPLIED";
  await prisma.contribution.update({
    where: { id: contribution.id },
    data: {
      providerDisputeStatus: input.disputeStatus.slice(0, 60),
      ...(input.disputeStatus !== "lost"
        ? { disputeLostOn: null }
        : contribution.providerDisputeStatus !== "lost"
          ? { disputeLostOn: storedDayOf(input.at ?? new Date(), await getOrganizationTimeZone(input.organizationId)) }
          : {}),
    },
  });
  const { createAuditEvent } = await import("@/lib/audit");
  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: null,
    action: "giving.dispute_status_changed",
    entityType: "contribution",
    entityId: contribution.id,
    metadata: { disputeStatus: input.disputeStatus.slice(0, 60) },
  });
  return "APPLIED";
}

/**
 * Money of a gift that was paid back by hand, in cash or by check. It is a
 * separate entry (ContributionRefundEvent) on the day it was paid back: the
 * gift keeps its amount and its day. Card gifts go back through issueRefund.
 */
export async function recordOfflineRefund(input: {
  organizationId: string;
  contributionId: string;
  /** Nothing means all that is left. */
  amount?: number | null;
  reason: string;
  /** The day it was paid back; today if left out. */
  refundedOn?: string | null;
  /** One per intended refund: pressing twice records one. */
  requestKey: string;
  actorUserId: string;
  actorEmail?: string | null;
}) {
  const { organizationId, contributionId } = input;
  const reason = input.reason.trim();
  if (!reason) throw new FinanceError("A reason is required to refund.");
  const timeZone = await getOrganizationTimeZone(organizationId);
  const today = todayIn(timeZone);
  const day = input.refundedOn ?? today;
  const { createAuditEvent } = await import("@/lib/audit");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "Contribution" WHERE id = ${contributionId} AND "organizationId" = ${organizationId} FOR UPDATE`;
    const gift = await tx.contribution.findFirst({ where: { id: contributionId, organizationId }, include: { member: { select: { userId: true } } } });
    if (!gift) throw new FinanceError("Contribution not found.", 404);
    const providerRefundId = `offline:${input.requestKey}`;
    const again = await tx.contributionRefundEvent.findUnique({ where: { providerRefundId } });
    if (again) {
      if (again.contributionId !== gift.id) throw new FinanceError("This request was already used for another gift.", 409);
      return { refundId: again.id, amountCents: again.amountCents, repeated: true };
    }
    if (gift.voidedAt) throw new FinanceError("A voided contribution cannot be refunded.", 409);
    if (gift.providerPaymentIntentId) throw new FinanceError("This gift was paid by card, so refund it through Stripe in Giving Operations.", 409);
    if (input.actorUserId === gift.contributorUserId || input.actorUserId === gift.member?.userId) {
      throw new FinanceError("This is your own gift. Ask another authorized officer to refund it.", 403);
    }
    if (day > today) throw new FinanceError("The date can't be in the future.");
    if (day < calendarDay(gift.contributionDate, timeZone)) throw new FinanceError("A refund can't be dated before the gift.");
    const left = toCents(gift.amount) - toCents(gift.refundedAmount);
    const cents = input.amount != null ? Math.round(input.amount * 100) : left;
    if (left <= 0) throw new FinanceError("Nothing is left of this gift to refund.", 409);
    if (!(cents > 0)) throw new FinanceError("Refund amount must be greater than zero.");
    if (cents > left) throw new FinanceError(`Only ${dollars(left)} is left of this gift.`, 409);

    const refundedOn = storedDay(day);
    const refund = await tx.contributionRefundEvent.create({
      data: { organizationId, contributionId: gift.id, providerRefundId, amountCents: cents, status: "succeeded", source: "offline", refundedOn },
    });
    const refundedCents = toCents(gift.refundedAmount) + cents;
    await tx.contribution.update({
      where: { id: gift.id },
      data: { refundedAmount: new Prisma.Decimal((refundedCents / 100).toFixed(2)), refundedAt: refundedOn, refundReason: reason, refundedByUserId: input.actorUserId },
    });
    await createAuditEvent({
      organizationId, actorUserId: input.actorUserId, actorEmail: input.actorEmail ?? null, action: "giving.refund_recorded", entityType: "contribution", entityId: gift.id,
      metadata: { refundId: refund.id, amountCents: cents, refundedOn: day, reason, refundedCentsBefore: refundedCents - cents, refundedCentsAfter: refundedCents },
      tx,
    });
    return { refundId: refund.id, amountCents: cents, repeated: false };
  });
}

/** §100 — controlled adjustment: money fields untouchable, permanent trail. */
export async function adjustContribution(input: {
  organizationId: string;
  contributionId: string;
  kind: "FUND_RECLASSIFICATION" | "ATTRIBUTION_CORRECTION";
  newFundId?: string | null;
  newMemberId?: string | null;
  newContributorName?: string | null;
  reason: string;
  actorUserId: string;
  actorEmail?: string | null;
}) {
  await ensureGivingRecordsAccessible(input.organizationId);
  const reason = input.reason.trim();
  if (!reason) throw new FinanceError("A reason is required for an adjustment.");
  const contribution = await prisma.contribution.findFirst({
    where: { id: input.contributionId, organizationId: input.organizationId },
  });
  if (!contribution) throw new FinanceError("Contribution not found.", 404);
  if (contribution.voidedAt) throw new FinanceError("A voided contribution cannot be adjusted.", 409);

  let before: Record<string, string | null>;
  let after: Record<string, string | null>;
  let update: Prisma.ContributionUpdateInput;

  if (input.kind === "FUND_RECLASSIFICATION") {
    if (!input.newFundId) throw new FinanceError("A destination fund is required.");
    const fund = await prisma.fund.findFirst({ where: { id: input.newFundId, organizationId: input.organizationId } });
    if (!fund) throw new FinanceError("Fund not found.", 404);
    if (fund.status === "ARCHIVED" || fund.status === "CLOSED") {
      throw new FinanceError(`"${fund.name}" is not open — reclassification targets must be usable funds.`, 409);
    }
    if (fund.id === contribution.fundId) throw new FinanceError("The contribution is already in that fund.", 409);
    before = { fundId: contribution.fundId };
    after = { fundId: fund.id };
    update = { fund: { connect: { id: fund.id } } };
  } else {
    const member = input.newMemberId
      ? await prisma.orgMember.findFirst({ where: { id: input.newMemberId, organizationId: input.organizationId } })
      : null;
    if (input.newMemberId && !member) throw new FinanceError("Member not found.", 404);
    before = { memberId: contribution.memberId, contributorName: contribution.contributorName, contributorUserId: contribution.contributorUserId };
    after = { memberId: member?.id ?? null, contributorName: input.newContributorName?.trim() || null, contributorUserId: member?.userId ?? null };
    update = {
      member: member ? { connect: { id: member.id } } : { disconnect: true },
      contributorName: input.newContributorName?.trim() || null,
      // The account follows the new credit, or the gift would stay on the
      // statement and history of the person it was taken from.
      contributorUser: member?.userId ? { connect: { id: member.userId } } : { disconnect: true },
    };
  }

  const [adjustment] = await prisma.$transaction([
    prisma.contributionAdjustment.create({
      data: {
        organizationId: input.organizationId,
        contributionId: contribution.id,
        kind: input.kind,
        before,
        after,
        reason,
        actorUserId: input.actorUserId,
      },
    }),
    prisma.contribution.update({ where: { id: contribution.id }, data: update }),
  ]);

  const { createAuditEvent } = await import("@/lib/audit");
  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail ?? null,
    action: "giving.contribution_adjusted",
    entityType: "contribution",
    entityId: contribution.id,
    metadata: { kind: input.kind, adjustmentId: adjustment.id, before, after, reason },
  });
  return adjustment;
}
