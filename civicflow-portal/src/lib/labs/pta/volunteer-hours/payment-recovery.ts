import type { Prisma, PtaVolunteerAssessmentCharge, PtaVolunteerBuyoutPurchase } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { PtaError } from "../errors";
import { recordVolunteerAssessmentPayment } from "./assessment-payments";
import { postRefund, unfinishedRefund } from "./corrections";
import { postLedgerEntry } from "./ledger";
import { closePaymentPage, isAccountLost, paidAmounts, StripeAccountLost, stripeForAccount, tryAgain } from "./payment-pages";
import { dollars, STRIPE_CONFIRMED, UNCHECKED } from "./payment-review";
import { recordVolunteerBuyoutPurchase } from "./purchases";

/**
 * Settling payments and refunds whose outcome isn't known here.
 *
 * Stripe's own answer always wins. An officer's word is accepted only when
 * the Stripe account is no longer connected, so that nobody can answer but
 * the organization, which still sees the payment in its own Stripe dashboard.
 * Nothing is ever settled by itself, and every decision is kept with its
 * evidence. If a payment settled as "not paid" turns out to be paid, it is
 * still credited and flagged as soon as Stripe can be asked again.
 */

type Actor = { userId: string; userEmail?: string | null };
export type PaymentKind = "purchase" | "charge";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** A page can be paid for an hour after it is made. */
const CARD_WAIT = 2 * HOUR;
/** A bank debit can take several working days to succeed or fail. */
const BANK_WAIT = 14 * DAY;
/** A refund that was just started may still be on its way to Stripe. */
const REFUND_WAIT = 10 * 60_000;

const invalid = (message: string) => new PtaError("PTA_VALIDATION_ERROR", message);
const date = (time: number) => new Date(time).toISOString().slice(0, 10);

async function assertNotOwnFamily(organizationId: string, householdId: string, actor: Actor) {
  const own = await prisma.ptaHouseholdAdult.findFirst({ where: { organizationId, householdId, userId: actor.userId }, select: { id: true } });
  if (own) throw new PtaError("PTA_SELF_APPROVAL_FORBIDDEN", "You can't settle a payment of your own family. Ask another authorized officer.");
}

async function resolveFlags(
  db: Prisma.TransactionClient,
  organizationId: string,
  where: Prisma.PtaVolunteerReviewFlagWhereInput,
  notes: string,
  actor: Actor
) {
  const open = await db.ptaVolunteerReviewFlag.findMany({
    where: { organizationId, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", ...where },
    select: { id: true },
  });
  for (const { id } of open) {
    const { count } = await db.ptaVolunteerReviewFlag.updateMany({
      where: { id, status: "OPEN" },
      data: { status: "RESOLVED", resolvedByUserId: actor.userId, resolvedAt: new Date(), resolutionNotes: notes },
    });
    if (count === 0) continue;
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.review_flag_resolved",
      entityType: "pta_volunteer_review_flag",
      entityId: id,
      metadata: { resolutionNotes: notes },
      tx: db,
    });
  }
}

async function loadAttempt(organizationId: string, kind: PaymentKind, id: string) {
  const row: PtaVolunteerBuyoutPurchase | PtaVolunteerAssessmentCharge | null =
    kind === "purchase"
      ? await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id, organizationId, status: "PENDING" } })
      : await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id, organizationId, status: { in: ["PENDING", "PARTIAL"] } } });
  const record = row?.pendingPaymentId ? await prisma.pendingPayment.findUnique({ where: { id: row.pendingPaymentId } }) : null;
  const sessionId = record?.stripeSessionId ?? row?.providerSessionId ?? null;
  if (!row) {
    // Another officer's answer came first: say so, without saying anything about other organizations.
    const settled =
      kind === "purchase"
        ? (await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id, organizationId, providerSessionId: { not: null } }, select: { status: true } }))?.status
        : await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { id, organizationId, status: "PAID" }, select: { status: true, paymentMethod: true } }).then((c) =>
            c && c.paymentMethod !== "STRIPE" ? "OFFLINE" : c?.status
          );
    if (settled === "OFFLINE") throw tryAgain("This charge was already paid offline. Reload the page.");
    if (settled && settled !== "PENDING") {
      throw tryAgain(`This payment was already settled as ${settled === "FAILED" ? "not paid" : "paid"}. Reload the page.`);
    }
  }
  if (row && kind === "charge" && !sessionId) {
    // The charge is still owed, but its last online payment was just settled as not paid.
    const last = await prisma.auditEvent.findFirst({
      where: { organizationId, action: "pta.volunteer_hours.payment_settled", resource: "pta_volunteer_assessment_charge", resourceId: id },
      orderBy: { createdAt: "desc" },
      select: { after: true },
    });
    if ((last?.after as { result?: string } | null)?.result === "NOT_PAID") throw tryAgain("This payment was already settled as not paid. Reload the page.");
  }
  if (!row || !row.stripeConnectedAccountId || !sessionId) throw invalid("There is no unsettled online payment here. Reload the page.");
  const totalCents = record?.totalCents ?? ("totalCents" in row ? row.totalCents : row.amountCents - row.amountPaidCents);
  return { row, account: row.stripeConnectedAccountId, record, sessionId, totalCents, startedAt: (record ?? row).createdAt };
}

export interface SettlePaymentInput {
  kind: PaymentKind;
  id: string;
  outcome: "PAID" | "NOT_PAID";
  /** What the officer saw, and where. */
  evidence: string;
  /** From the organization's own Stripe dashboard. Needed for PAID. */
  stripePaymentId?: string | null;
}

/** NEEDS_REVIEW: Stripe has the money, but it couldn't be credited; it is on the officers' review list. */
export type SettlePaymentResult = { settledBy: "stripe" | "officer"; result: "PAID" | "NOT_PAID" | "NEEDS_REVIEW"; alreadyRecorded?: true };

export async function settlePayment(organizationId: string, input: SettlePaymentInput, actor: Actor): Promise<SettlePaymentResult> {
  const evidence = input.evidence.trim();
  if (evidence.length < 10) throw invalid("Describe what you checked and what it showed.");
  const { row, account, record, sessionId, totalCents, startedAt } = await loadAttempt(organizationId, input.kind, input.id);
  await assertNotOwnFamily(organizationId, row.householdId, actor);

  const credit = (amounts: { amountTotalCents: number; providerPaymentIntentId: string | null; providerSessionId: string; currency?: string | null }) =>
    input.kind === "purchase"
      ? recordVolunteerBuyoutPurchase({ organizationId, purchaseId: row.id, stripeConnectedAccountId: account, ...amounts })
      : recordVolunteerAssessmentPayment({ organizationId, chargeId: row.id, stripeConnectedAccountId: account, ...amounts });

  const finish = async (settledBy: "stripe" | "officer", result: SettlePaymentResult["result"], tx?: Prisma.TransactionClient): Promise<SettlePaymentResult> => {
    if (result !== "NEEDS_REVIEW") await resolveFlags(tx ?? prisma, organizationId, { sourceType: UNCHECKED, sourceId: sessionId }, `${result === "PAID" ? "Paid" : "Not paid"}. ${evidence}`, actor);
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.payment_settled",
      entityType: input.kind === "purchase" ? "pta_volunteer_buyout_purchase" : "pta_volunteer_assessment_charge",
      entityId: row.id,
      metadata: { settledBy, result, officerAnswer: input.outcome, evidence, stripePaymentId: input.stripePaymentId ?? null, totalCents },
      tx,
    });
    return { settledBy, result };
  };
  const giveUp = async (settledBy: "stripe" | "officer") =>
    prisma.$transaction(async (tx) => {
      if (input.kind === "purchase") {
        const { count } = await tx.ptaVolunteerBuyoutPurchase.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "FAILED" } });
        if (count === 0) throw tryAgain("This payment was already settled by another answer. Reload the page.");
      } else {
        // The charge stays owed, but no longer points at this attempt.
        const { count } = await tx.ptaVolunteerAssessmentCharge.updateMany({
          where: { id: row.id, status: { in: ["PENDING", "PARTIAL"] }, pendingPaymentId: row.pendingPaymentId, providerSessionId: row.providerSessionId },
          data: { pendingPaymentId: null, providerSessionId: null },
        });
        if (count === 0) throw tryAgain("This payment was already settled by another answer. Reload the page.");
      }
      return finish(settledBy, "NOT_PAID", tx);
    });

  // Stripe first. Its answer counts, whatever the officer chose.
  try {
    const page = await closePaymentPage(await stripeForAccount(account), account, sessionId);
    if (page.state === "processing") throw tryAgain("Stripe can still see this payment, and the bank is processing it. It settles by itself; please wait.");
    if (page.state === "closed") return giveUp("stripe");
    const { outcome } = await credit(paidAmounts(page.session));
    if (outcome === "REJECTED") return finish("stripe", "NEEDS_REVIEW");
    const done = await finish("stripe", "PAID");
    return outcome === "ALREADY_RECORDED" ? { ...done, alreadyRecorded: true } : done;
  } catch (error) {
    if (!(error instanceof StripeAccountLost)) throw error;
  }

  if (input.outcome === "NOT_PAID") {
    const wait = record?.status === "PROCESSING" ? BANK_WAIT : CARD_WAIT;
    const ready = startedAt.getTime() + wait;
    if (Date.now() < ready) {
      throw tryAgain(
        record?.status === "PROCESSING"
          ? `A bank payment can still arrive until ${date(ready)}. Please wait until then, or settle it as paid if it has arrived.`
          : "This payment page may still be open. Please wait two hours after the family started."
      );
    }
    return giveUp("officer");
  }

  const paymentId = input.stripePaymentId?.trim() ?? "";
  // One answer for a malformed ID and for one that can't be used here, wherever it is recorded.
  const badId = () => invalid("Enter the payment ID from the organization's Stripe dashboard. It starts with pi_, ch_ or py_, and isn't recorded for another payment.");
  if (!/^(pi|ch|py)_[A-Za-z0-9]{8,}$/.test(paymentId)) throw badId();
  const used =
    // Volunteer payment IDs are unique across all organizations.
    (await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { providerPaymentIntentId: paymentId }, select: { id: true } })) ??
    (await prisma.ptaVolunteerAssessmentCharge.findFirst({ where: { providerPaymentIntentId: paymentId }, select: { id: true } })) ??
    (await prisma.contribution.findFirst({ where: { organizationId, providerPaymentIntentId: paymentId }, select: { id: true } }));
  if (used) throw badId();
  // The officer's answer is kept with the payment it records, so that Stripe's later message always finds it.
  let settled: SettlePaymentResult | undefined;
  const alsoSave = async (tx: Prisma.TransactionClient) => (settled = await finish("officer", "PAID", tx));
  const amounts = { amountTotalCents: totalCents, providerPaymentIntentId: paymentId, providerSessionId: sessionId, alsoSave };
  let outcome: string;
  try {
    ({ outcome } =
      input.kind === "purchase"
        ? await recordVolunteerBuyoutPurchase({ organizationId, purchaseId: row.id, stripeConnectedAccountId: account, ...amounts, onlyPending: true })
        : await recordVolunteerAssessmentPayment({ organizationId, chargeId: row.id, stripeConnectedAccountId: account, ...amounts, attempt: { pendingPaymentId: row.pendingPaymentId, providerSessionId: row.providerSessionId } }));
  } catch (error) {
    // Recorded somewhere a moment ago.
    if ((error as { code?: string } | null)?.code === "P2002") throw badId();
    throw error;
  }
  if (outcome !== "RECORDED" || !settled) throw tryAgain("This payment was already settled by another answer. Reload the page.");
  return settled;
}

export interface SettleRefundInput {
  purchaseId: string;
  /** SENT: the refund exists in Stripe. NOT_SENT: it was never made. FAILED: it was recorded here, then failed in Stripe. */
  outcome: "SENT" | "NOT_SENT" | "FAILED";
  evidence: string;
  /** The refund's ID in Stripe. Needed for SENT. */
  stripeRefundId?: string | null;
  /** Hours to take back, for a refund that was made in Stripe itself. */
  refundMinutes?: number;
  refundAmountCents?: number;
}

/** Finishes or cancels a refund that stopped halfway, or records one that was made in Stripe itself. Never sends money. */
export async function settleRefund(organizationId: string, input: SettleRefundInput, actor: Actor) {
  const evidence = input.evidence.trim();
  if (evidence.length < 10) throw invalid("Describe what you checked and what it showed.");
  const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirst({
    where: { id: input.purchaseId, organizationId, status: { in: ["COMPLETED", "REFUNDED"] }, paymentMethod: "STRIPE" },
  });
  if (!purchase?.providerPaymentIntentId || !purchase.stripeConnectedAccountId) throw invalid("Online purchase not found in this organization.");
  await assertNotOwnFamily(organizationId, purchase.householdId, actor);
  if (input.outcome === "FAILED") {
    const online = { ...purchase, providerPaymentIntentId: purchase.providerPaymentIntentId, stripeConnectedAccountId: purchase.stripeConnectedAccountId };
    return settleFailedRefund(online, input.stripeRefundId?.trim() ?? "", evidence, actor);
  }

  const refundId = input.stripeRefundId?.trim() ?? "";
  if (input.outcome === "SENT" && !/^(re|pyr)_[A-Za-z0-9]{8,}$/.test(refundId)) throw invalid("Enter the refund ID from Stripe. It starts with re_ or pyr_.");
  const unfinished = await unfinishedRefund(purchase);
  const minutes = unfinished?.minutes ?? input.refundMinutes ?? 0;
  const cents = unfinished?.cents ?? input.refundAmountCents ?? 0;
  if (!unfinished && input.outcome === "NOT_SENT") throw invalid("This purchase has no unfinished refund.");
  if (unfinished && Date.now() - purchase.updatedAt.getTime() < REFUND_WAIT) {
    throw tryAgain("This refund was started a few minutes ago and may still be on its way to Stripe. Please wait 10 minutes, then check again.");
  }
  if (
    !unfinished &&
    (minutes <= 0 || cents <= 0 || minutes > purchase.hoursElectedMinutes - purchase.refundedMinutes || cents > purchase.totalCents - purchase.refundedAmountCents)
  ) {
    throw invalid("Enter the refunded amount and the hours to take back. They can't be more than what is left of this purchase.");
  }

  let settledBy: "stripe" | "officer" = "stripe";
  try {
    const stripe = await stripeForAccount(purchase.stripeConnectedAccountId);
    const refunds = (
      await stripe.refunds.list({ payment_intent: purchase.providerPaymentIntentId, limit: 100 }, { stripeAccount: purchase.stripeConnectedAccountId })
    ).data.filter((r) => r.status !== "failed" && r.status !== "canceled");
    if (input.outcome === "SENT") {
      const refund = refunds.find((r) => r.id === refundId);
      if (!refund) throw invalid("Stripe has no such refund for this payment, or it failed.");
      if (refund.amount !== cents) throw invalid(`Stripe shows a different amount for this refund: $${(refund.amount / 100).toFixed(2)}.`);
    } else if (refunds.reduce((sum, r) => sum + r.amount, 0) > purchase.refundedAmountCents - cents) {
      throw invalid("Stripe shows that this refund was sent. Settle it as sent instead.");
    }
  } catch (error) {
    if (!isAccountLost(error)) throw error;
    settledBy = "officer";
  }

  await prisma.$transaction(async (tx) => {
    // Finishing a refund leaves the purchase as it is, so its row alone can't
    // stop two refund IDs at once: hold it, and look at the ledger again.
    await tx.$queryRaw`SELECT id FROM "PtaVolunteerBuyoutPurchase" WHERE id = ${purchase.id} FOR UPDATE`;
    if (unfinished) {
      const still = await unfinishedRefund(purchase, tx);
      if (still?.cents !== unfinished.cents || still?.minutes !== unfinished.minutes) throw tryAgain("This refund was just settled. Reload the page.");
    }
    if (input.outcome === "SENT") {
      const posted = await tx.ptaVolunteerLedgerEntry.findFirst({
        where: { organizationId, sourceType: "buyoutPurchaseRefundPayment", sourceId: refundId },
        select: { id: true },
      });
      if (posted) throw invalid("That refund is already recorded.");
    }
    const seen = { id: purchase.id, refundedMinutes: purchase.refundedMinutes, refundedAmountCents: purchase.refundedAmountCents };
    const change = input.outcome === "NOT_SENT" ? -1 : unfinished ? 0 : 1;
    const refundedMinutes = purchase.refundedMinutes + change * minutes;
    const { count } = await tx.ptaVolunteerBuyoutPurchase.updateMany({
      where: seen,
      data: {
        refundedMinutes,
        refundedAmountCents: purchase.refundedAmountCents + change * cents,
        status: refundedMinutes >= purchase.hoursElectedMinutes ? "REFUNDED" : "COMPLETED",
      },
    });
    if (count === 0) throw tryAgain("This purchase just changed. Reload the page.");
    if (input.outcome === "SENT") await postRefund(purchase, { minutes, cents, sourceId: refundId, reason: evidence, userId: actor.userId }, tx);
    await resolveFlags(
      tx,
      organizationId,
      {
        OR: [
          { sourceType: { in: ["buyoutRefund", "buyoutRefundUnfinished"] }, sourceId: { startsWith: `${purchase.id}:` } },
          // Money Stripe shows as refunded is answered only by recording a refund that was sent.
          ...(input.outcome === "SENT" ? [{ sourceType: "stripeRefund", sourceId: { startsWith: `${purchase.providerPaymentIntentId}:` } }] : []),
        ],
      },
      `${input.outcome === "SENT" ? "Refund sent" : "Refund not sent"}. ${evidence}`,
      actor
    );
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.refund_settled",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: purchase.id,
      metadata: { settledBy, outcome: input.outcome, evidence, stripeRefundId: refundId || null, minutes, cents },
      tx,
    });
  });
  return { settledBy, outcome: input.outcome, minutes, cents };
}

/**
 * A refund that was recorded here, with its hours taken back, and that failed
 * in Stripe later: the family has neither the money nor the hours. Puts both
 * back on the purchase, with ledger lines that undo the refund's own, so that
 * it can be refunded again. Never sends money.
 */
async function settleFailedRefund(
  purchase: PtaVolunteerBuyoutPurchase & { providerPaymentIntentId: string; stripeConnectedAccountId: string },
  refundId: string,
  evidence: string,
  actor: Actor
) {
  const { organizationId } = purchase;
  const lines = await prisma.ptaVolunteerLedgerEntry.findMany({
    where: { organizationId, sourceId: refundId, sourceType: { in: ["buyoutPurchaseRefund", "buyoutPurchaseRefundPayment"] }, reversalOf: { sourceType: "buyoutPurchase", sourceId: purchase.id } },
  });
  const cents = lines.find((l) => l.entryType === "REFUND")?.amountCents ?? 0;
  const minutes = lines.find((l) => l.entryType === "PURCHASE_REFUND")?.minutes ?? 0;
  if (!refundId || cents <= 0) throw invalid("That refund isn't recorded for this purchase.");

  let settledBy: "stripe" | "officer" = "stripe";
  try {
    const stripe = await stripeForAccount(purchase.stripeConnectedAccountId);
    const refunds = (await stripe.refunds.list({ payment_intent: purchase.providerPaymentIntentId, limit: 100 }, { stripeAccount: purchase.stripeConnectedAccountId })).data;
    const refund = refunds.find((r) => r.id === refundId);
    if (refund?.status !== "failed" && refund?.status !== "canceled") throw invalid("Stripe doesn't show this refund as failed.");
  } catch (error) {
    if (!isAccountLost(error)) throw error;
    // Only Stripe raises this item, so an officer's word is never all there is.
    const told = await prisma.ptaVolunteerReviewFlag.findFirst({
      where: { organizationId, flagType: "PAYMENT_NEEDS_REVIEW", sourceType: "stripeRefundFailed", sourceId: refundId, status: "OPEN" },
      select: { id: true },
    });
    if (!told) throw invalid("Stripe can't be asked about this refund, and it never reported it as failed. Nothing was changed; ask Stripe support.");
    settledBy = "officer";
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PtaVolunteerBuyoutPurchase" WHERE id = ${purchase.id} FOR UPDATE`;
    const undone = await tx.ptaVolunteerLedgerEntry.findFirst({ where: { organizationId, sourceType: "buyoutPurchaseRefundFailed", sourceId: refundId }, select: { id: true } });
    if (undone) throw invalid("That failed refund is already recorded.");
    const now = await tx.ptaVolunteerBuyoutPurchase.findUniqueOrThrow({ where: { id: purchase.id } });
    if (now.refundedAmountCents < cents || now.refundedMinutes < minutes) throw tryAgain("This purchase just changed. Reload the page.");
    await tx.ptaVolunteerBuyoutPurchase.update({
      where: { id: purchase.id },
      data: { refundedAmountCents: now.refundedAmountCents - cents, refundedMinutes: now.refundedMinutes - minutes, status: "COMPLETED" },
    });
    const reversed = lines[0].reversalOfId;
    const entry = {
      organizationId,
      requirementPeriodId: purchase.requirementPeriodId,
      householdId: purchase.householdId,
      approvalStatus: "APPROVED" as const,
      sourceType: "buyoutPurchaseRefundFailed",
      sourceId: refundId,
      reason: evidence,
      createdByUserId: actor.userId,
      reversalOfId: reversed,
      tx,
    };
    await postLedgerEntry({ ...entry, entryType: "PURCHASE_REFUND", minutes: -minutes, amountCents: -cents, description: `Refund ${refundId} failed: ${(minutes / 60).toString()}h given back` });
    await postLedgerEntry({ ...entry, entryType: "REFUND", amountCents: -cents, description: `Refund ${refundId} failed: ${dollars(cents)} not returned` });
    await resolveFlags(tx, organizationId, { sourceType: "stripeRefundFailed", sourceId: refundId }, `Refund failed; recorded. ${evidence}`, actor);
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.refund_settled",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: purchase.id,
      metadata: { settledBy, outcome: "FAILED", evidence, stripeRefundId: refundId, minutes, cents },
      tx,
    });
  });
  return { settledBy, outcome: "FAILED" as const, minutes, cents };
}

/** Everything an officer needs to see about this period's payments. Changes nothing and doesn't ask Stripe. */
export async function listVolunteerPayments(organizationId: string, requirementPeriodId: string, now = Date.now()) {
  const where = { organizationId, requirementPeriodId };
  const household = { select: { displayName: true } };
  const LIMIT = 200;
  const read = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where, include: { household }, orderBy: { createdAt: "desc" }, take: LIMIT + 1 });
  const purchases = read.slice(0, LIMIT);
  const allCharges = await prisma.ptaVolunteerAssessmentCharge.findMany({
    where: { ...where, status: { not: "VOID" } },
    include: { household },
    orderBy: { createdAt: "desc" },
    take: LIMIT + 1,
  });
  // Everything that needs an answer, however old: the history's limit doesn't apply.
  const pendingPurchases = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { ...where, status: "PENDING", providerSessionId: { not: null } }, include: { household } });
  const charges = await prisma.ptaVolunteerAssessmentCharge.findMany({
    where: { ...where, status: { in: ["PENDING", "PARTIAL"] }, providerSessionId: { not: null } },
    include: { household },
  });
  const ids = [...purchases, ...pendingPurchases, ...charges].map((p) => p.pendingPaymentId).filter((id): id is string => Boolean(id));
  const records = new Map((await prisma.pendingPayment.findMany({ where: { id: { in: ids } } })).map((r) => [r.id, r]));
  const lost = new Set(
    (await prisma.ptaVolunteerReviewFlag.findMany({ where: { ...where, sourceType: UNCHECKED, status: "OPEN" }, select: { sourceId: true } })).map((f) => f.sourceId)
  );

  const toSettle = [
    ...pendingPurchases.map((p) => ({ ...p, kind: "purchase" as const, cents: p.totalCents })),
    ...charges.map((c) => ({ ...c, kind: "charge" as const, cents: c.amountCents - c.amountPaidCents })),
  ].flatMap((p) => {
    const record = p.pendingPaymentId ? records.get(p.pendingPaymentId) : undefined;
    const since = (record ?? p).createdAt;
    const accountLost = lost.has(record?.stripeSessionId ?? p.providerSessionId);
    const bank = record?.status === "PROCESSING";
    // A page that was opened a moment ago is nothing to worry about.
    if (!accountLost && !bank && now - since.getTime() < CARD_WAIT) return [];
    return [
      {
        kind: p.kind,
        id: p.id,
        family: p.household.displayName,
        cents: record?.totalCents ?? p.cents,
        since: since.toISOString(),
        state: accountLost ? ("ACCOUNT_LOST" as const) : bank ? ("BANK_PROCESSING" as const) : ("UNCONFIRMED" as const),
      },
    ];
  });

  const unfinishedRefunds = [];
  const unconfirmedRefund = new Map<string, number>();
  // What unfinishedRefund works out, for all refunded purchases at once.
  const refunded = await prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { ...where, refundedAmountCents: { gt: 0 } }, include: { household } });
  const refundLines = refunded.length
    ? await prisma.ptaVolunteerLedgerEntry.findMany({
        where: { organizationId, entryType: { in: ["PURCHASE_REFUND", "REFUND"] }, reversalOf: { sourceType: "buyoutPurchase", sourceId: { in: refunded.map((p) => p.id) } } },
        select: { entryType: true, minutes: true, amountCents: true, reversalOf: { select: { sourceId: true } } },
      })
    : [];
  const posted = new Map<string, { cents: number; minutes: number }>();
  for (const line of refundLines) {
    const key = line.reversalOf?.sourceId ?? "";
    const sum = posted.get(key) ?? { cents: 0, minutes: 0 };
    if (line.entryType === "REFUND") sum.cents += line.amountCents ?? 0;
    else sum.minutes += line.minutes;
    posted.set(key, sum);
  }
  for (const purchase of refunded) {
    const sum = posted.get(purchase.id) ?? { cents: 0, minutes: 0 };
    const missing = { cents: purchase.refundedAmountCents - sum.cents, minutes: purchase.refundedMinutes - sum.minutes };
    if (missing.cents <= 0 && missing.minutes <= 0) continue;
    unconfirmedRefund.set(purchase.id, Math.max(0, missing.cents));
    if (now - purchase.updatedAt.getTime() >= REFUND_WAIT) unfinishedRefunds.push({ purchaseId: purchase.id, family: purchase.household.displayName, ...missing });
  }

  // Online payments an officer entered because Stripe couldn't be asked: Stripe never confirmed them.
  const settled = await prisma.auditEvent.findMany({
    where: { organizationId, action: { in: ["pta.volunteer_hours.payment_settled", STRIPE_CONFIRMED] }, resourceId: { in: [...purchases, ...allCharges].map((p) => p.id) } },
    select: { resourceId: true, action: true, after: true },
  });
  const confirmedLater = new Set(settled.filter((e) => e.action === STRIPE_CONFIRMED).map((e) => e.resourceId));
  const unverified = new Set(
    settled
      .filter((e) => (e.after as { settledBy?: string; result?: string } | null)?.settledBy === "officer" && (e.after as { result?: string }).result === "PAID")
      .map((e) => e.resourceId)
      .filter((id) => !confirmedLater.has(id))
  );
  const review = new Set(
    (
      await prisma.ptaVolunteerReviewFlag.findMany({
        where: { ...where, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", sourceType: { in: ["buyoutPurchase", "paymentIdMismatch"] }, sourceId: { in: purchases.map((p) => p.id) } },
        select: { sourceId: true },
      })
    ).map((f) => f.sourceId)
  );
  // A charge's payment problems: a payment that couldn't be credited (one charge per family and period), or money Stripe shows as refunded.
  const chargeFlags = await prisma.ptaVolunteerReviewFlag.findMany({
    where: { ...where, status: "OPEN", flagType: "PAYMENT_NEEDS_REVIEW", sourceType: { in: ["assessmentPaymentSession", "stripeRefund", "paymentIdMismatch"] } },
    select: { sourceType: true, sourceId: true, householdId: true },
  });
  const flaggedFamilies = new Set(chargeFlags.filter((f) => f.sourceType === "assessmentPaymentSession").map((f) => f.householdId));
  const refundedPayments = new Set(chargeFlags.filter((f) => f.sourceType === "stripeRefund").map((f) => f.sourceId?.split(":")[0]));
  const mismatched = new Set(chargeFlags.filter((f) => f.sourceType === "paymentIdMismatch").map((f) => f.sourceId));
  const chargeNeedsReview = (c: { id: string; householdId: string; providerPaymentIntentId: string | null }) =>
    flaggedFamilies.has(c.householdId) || mismatched.has(c.id) || Boolean(c.providerPaymentIntentId && refundedPayments.has(c.providerPaymentIntentId));
  const confirmation = (p: { id: string; paymentMethod: string | null }) =>
    p.paymentMethod && p.paymentMethod !== "STRIPE" ? ("OFFLINE" as const) : unverified.has(p.id) ? ("OFFICER_UNVERIFIED" as const) : ("STRIPE" as const);

  // Refunds recorded here that failed in Stripe later.
  const failedFlags = await prisma.ptaVolunteerReviewFlag.findMany({ where: { ...where, sourceType: "stripeRefundFailed", status: "OPEN" }, select: { sourceId: true } });
  const failedLines = await prisma.ptaVolunteerLedgerEntry.findMany({
    where: { organizationId, entryType: "REFUND", sourceType: "buyoutPurchaseRefundPayment", sourceId: { in: failedFlags.map((f) => f.sourceId!).filter(Boolean) } },
    include: { reversalOf: { select: { sourceId: true } }, household },
  });
  const failedRefunds = failedLines.flatMap((l) =>
    l.reversalOf?.sourceId ? [{ purchaseId: l.reversalOf.sourceId, refundId: l.sourceId!, family: l.household.displayName, cents: l.amountCents ?? 0 }] : []
  );

  const job = await prisma.scheduledJob.findUnique({
    where: { key: "volunteer-payment-check" },
    select: { enabled: true, paused: true, lastSuccessAt: true, lastStatus: true },
  });
  return {
    toSettle,
    unfinishedRefunds,
    failedRefunds,
    history: purchases.map((p) => {
      // The refunded total in three parts that never overlap: done, not finished, and failed in Stripe.
      const unconfirmedRefundCents = Math.min(p.refundedAmountCents, unconfirmedRefund.get(p.id) ?? 0);
      const failedRefundCents = Math.min(
        p.refundedAmountCents - unconfirmedRefundCents,
        failedRefunds.filter((r) => r.purchaseId === p.id).reduce((sum, r) => sum + r.cents, 0)
      );
      return {
      id: p.id,
      family: p.household.displayName,
      status: p.status,
      method: p.paymentMethod,
      reference: p.offlineReference,
      minutes: p.hoursElectedMinutes,
      cents: p.totalCents,
      refundedMinutes: p.refundedMinutes,
      refundedCents: p.refundedAmountCents,
      /** Part of refundedCents that is counted but not finished. */
      unconfirmedRefundCents,
      /** Part of refundedCents that Stripe reported as failed; an officer still has to record it. */
      failedRefundCents,
      /** Part of refundedCents that went through. */
      refundDoneCents: p.refundedAmountCents - unconfirmedRefundCents - failedRefundCents,
      confirmation: confirmation(p),
      needsReview: review.has(p.id),
      bankProcessing: Boolean(p.pendingPaymentId && records.get(p.pendingPaymentId)?.status === "PROCESSING" && p.status === "PENDING"),
      date: (p.completedAt ?? p.createdAt).toISOString(),
      };
    }),
    charges: allCharges.slice(0, LIMIT).map((c) => ({
      id: c.id,
      family: c.household.displayName,
      status: c.status,
      method: c.paymentMethod,
      reference: c.offlineReference,
      cents: c.amountCents,
      paidCents: c.amountPaidCents,
      refundedCents: c.refundedCents,
      confirmation: c.status === "PAID" ? confirmation(c) : null,
      needsReview: chargeNeedsReview(c),
      date: (c.paidAt ?? c.createdAt).toISOString(),
    })),
    truncated: read.length > LIMIT || allCharges.length > LIMIT,
    dailyCheck: { on: Boolean(job?.enabled && !job.paused), lastSuccessAt: job?.lastSuccessAt?.toISOString() ?? null, lastStatus: job?.lastStatus ?? null },
  };
}
