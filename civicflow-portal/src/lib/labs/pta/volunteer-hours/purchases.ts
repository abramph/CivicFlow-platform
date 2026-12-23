import type Stripe from "stripe";
import { Prisma, type PtaVolunteerBuyoutPurchase, type PtaVolunteerElectionType, type PtaVolunteerPurchasePaymentMethod } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { getServerEnv } from "@/lib/env";
import { derivePaymentNature, resolveCoveragePlan } from "@/lib/payments/cost-policy";
import { attachStripeSession, createPendingPayment } from "@/lib/payments/pending-payments";
import { getStripeForMode, resolveConnectedAccountForCharges } from "@/lib/payments/stripe-connect";
import { prisma } from "@/lib/prisma";
import { PtaError } from "../errors";
import { resolveLockedOrFreshQuote } from "./elections";
import { postLedgerEntry } from "./ledger";
import { closePaymentPage, isStarting, paidAmounts, paymentPageExpiry, readPaymentPage, stripeForAccount, tryAgain } from "./payment-pages";
import { checkingPayment, dollars, flagIfPaidTooMuch, flagPayment, minutesRequired, noteStripeConfirmation, supersedePendingResolutions } from "./payment-review";

/**
 * Replaces a family's unfinished purchases.
 *
 * Checkout passes `only`: the one PENDING row it inspected, whose page it has
 * already read and closed (or found never reached Stripe and old enough to
 * be a crash). Only that row is superseded, and only while it still has the
 * session that was seen, so a row another request created, or attached a
 * session to, after that check is never superseded.
 *
 * Without `only` (an offline payment), every unfinished purchase is replaced,
 * and each one's payment page is closed at Stripe first: marking a row FAILED
 * here doesn't stop anyone paying a page that is still open in another tab.
 * Each row is again superseded only while it has the session that was closed.
 */
async function supersedePendingPurchases(
  organizationId: string,
  periodId: string,
  householdId: string,
  actor: { userId: string; userEmail?: string | null },
  only?: { id: string; providerSessionId: string | null }
) {
  const pending = await prisma.ptaVolunteerBuyoutPurchase.findMany({
    where: {
      organizationId,
      requirementPeriodId: periodId,
      householdId,
      status: "PENDING",
      ...(only ? { id: only.id, providerSessionId: only.providerSessionId } : {}),
    },
  });
  if (pending.length === 0) return;
  if (!only) for (const purchase of pending) await closePurchasePage(purchase);

  const ids: string[] = [];
  for (const purchase of pending) {
    const { count } = await prisma.ptaVolunteerBuyoutPurchase.updateMany({
      where: { id: { in: [purchase.id] }, status: "PENDING", providerSessionId: only ? only.providerSessionId : purchase.providerSessionId },
      data: { status: "FAILED" },
    });
    if (count > 0) ids.push(purchase.id);
  }
  if (ids.length === 0) return;

  await createAuditEvent({
    organizationId,
    actorUserId: actor.userId,
    actorEmail: actor.userEmail ?? null,
    action: "pta.volunteer_hours.pending_purchase_superseded",
    entityType: "pta_volunteer_buyout_purchase",
    entityId: ids[0],
    metadata: { supersededPurchaseIds: ids, householdId, periodId },
  });
}

const PAID_MESSAGE = "Your earlier payment went through and the hours are credited. Reload the page to see them.";
const PROCESSING_MESSAGE = "An earlier payment is still being processed by the bank. Please wait for it to finish before paying again.";

/**
 * Makes sure that an unfinished purchase can't be paid any more before
 * another one takes its place. If it was paid after all, it is credited and
 * the new attempt stops.
 */
async function closePurchasePage(purchase: PtaVolunteerBuyoutPurchase, stripe?: Stripe) {
  if (!purchase.providerSessionId) {
    if (isStarting(purchase.createdAt)) throw tryAgain("Another checkout for this household is already being prepared. Please try again in a moment.");
    return;
  }
  const account = purchase.stripeConnectedAccountId;
  if (!account) return;
  const sessionId = purchase.providerSessionId;
  const client = stripe ?? (await stripeForAccount(account));
  const page = await checkingPayment(purchase, () => closePaymentPage(client, account, sessionId));
  if (page.state === "processing") throw tryAgain(PROCESSING_MESSAGE);
  if (page.state === "paid") {
    await recordVolunteerBuyoutPurchase({
      organizationId: purchase.organizationId,
      purchaseId: purchase.id,
      stripeConnectedAccountId: account,
      ...paidAmounts(page.session),
    });
    throw tryAgain(PAID_MESSAGE);
  }
}

/** After a family has paid, no other page of theirs should stay payable. */
async function closeOtherPages(paid: { id: string; organizationId: string; requirementPeriodId: string; householdId: string }) {
  const { organizationId, requirementPeriodId, householdId } = paid;
  const others = await prisma.ptaVolunteerBuyoutPurchase.findMany({
    where: { organizationId, requirementPeriodId, householdId, status: "PENDING", id: { not: paid.id } },
  });
  for (const other of others) {
    try {
      // With no page yet, marking it FAILED makes the checkout that is
      // preparing it close the page itself.
      if (other.providerSessionId) await closePurchasePage(other);
      await prisma.ptaVolunteerBuyoutPurchase.updateMany({
        where: { id: other.id, status: "PENDING", providerSessionId: other.providerSessionId },
        data: { status: "FAILED" },
      });
    } catch {
      // It stays PENDING. If it is paid, the payment is credited and flagged.
    }
  }
}

/** Leftover hours that were already billed are paid through that charge. */
async function assertNotBilled(organizationId: string, requirementPeriodId: string, householdId: string) {
  const charge = await prisma.ptaVolunteerAssessmentCharge.findFirst({
    where: { organizationId, requirementPeriodId, householdId, status: { not: "VOID" } },
    select: { id: true },
  });
  if (charge) throw new PtaError("PTA_VALIDATION_ERROR", "This family's leftover hours have already been billed. Use that charge instead of a buyout.");
}

const settledCount = (db: Prisma.TransactionClient, organizationId: string, requirementPeriodId: string, householdId: string) =>
  db.ptaVolunteerBuyoutPurchase.count({
    where: { organizationId, requirementPeriodId, householdId, status: { in: ["COMPLETED", "REFUNDED"] } },
  });

/** One change to a family's purchases at a time. Keep calls to Stripe out of it. */
async function withFamilyLock<T>(periodId: string, householdId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`volunteer-buyout:${periodId}:${householdId}`}, 0))`;
    return work(tx);
  });
}

/** Stops when a payment arrived after the price was worked out. */
async function assertNothingNewPaid(tx: Prisma.TransactionClient, before: number, organizationId: string, periodId: string, householdId: string) {
  if ((await settledCount(tx, organizationId, periodId, householdId)) !== before) {
    throw tryAgain("Another payment for this family was just recorded. Check it before adding a new one.");
  }
}

/**
 * RV-2: true for a lost race against
 * PtaVolunteerBuyoutPurchase_org_period_household_pending — "at most one
 * PENDING purchase per (organizationId, requirementPeriodId, householdId)"
 * (see the schema-drift warning on that model). Mirrors
 * assessments.ts's isDuplicateChargeConstraintViolation exactly, including
 * the two-shape target handling (a schema-declared constraint reports its
 * target as a column-name array; an index Prisma has no @@unique/@@index
 * representation for may instead report the raw index name as a string) —
 * see that function's comment for the full explanation. This function is
 * only ever called on an error thrown by `ptaVolunteerBuyoutPurchase.create`,
 * so reusing the same column-name pair as assessments.ts's check (both
 * partial indexes share these two column names, on different tables) is
 * unambiguous in practice.
 */
function isDuplicatePendingPurchaseConstraintViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.includes("householdId") && target.includes("requirementPeriodId");
  if (typeof target === "string") return target.includes("org_period_household_pending");
  return false;
}

/** The choice a purchase refers to must be this family's own, for this period. */
async function assertOwnElection(organizationId: string, periodId: string, householdId: string, electionId?: string | null) {
  if (!electionId) return;
  const election = await prisma.ptaVolunteerBuyoutElection.findFirst({
    where: { id: electionId, organizationId, requirementPeriodId: periodId, householdId },
    select: { id: true },
  });
  if (!election) throw new PtaError("PTA_ELECTION_NOT_FOUND", "That buyout choice was not found. Reload the page and try again.");
}

/**
 * Reuses Unestra's existing Stripe Connect + COST-POLICY v2 checkout
 * infrastructure exactly as giving does (src/app/api/giving/checkout/route.ts)
 * — no parallel payment plumbing. Never trusts a client-supplied price.
 * The quote is resolved via `resolveLockedOrFreshQuote`
 * (docs/pta-volunteer-hours-pricing-lock-design.md, FC-4): a window
 * configured `lockTiming=ELECTION` honors the linked election's frozen
 * price; every other case re-resolves fresh at this exact moment, which is
 * where a `lockTiming=CHECKOUT` window's rate is genuinely locked — Stripe
 * Checkout Sessions require a fixed unit_amount at creation, and that
 * amount is then frozen through webhook fulfillment (recordVolunteerBuyoutPurchase
 * never reprices). Classified "pta-volunteer-buyout" — never a
 * donation/tax-deductible contribution (spec §17).
 *
 * RV-2: database-backed idempotency, not just the check-then-act supersede
 * pass. Before creating anything, a still-open PENDING purchase for this
 * household+period is reused (same URL returned) rather than superseded —
 * this is what makes a page reload or a second click of "Buy out hours"
 * return the family to the SAME Stripe session instead of quietly
 * cancelling it out from under them (the exact "request A supersedes
 * request B after B has already advanced toward payment" gap flagged in
 * review). Only when no PENDING purchase exists, or the existing one's
 * session is gone/expired/complete, does the code fall through to
 * `supersedePendingPurchases` + a fresh `create`. The `create` itself is
 * wrapped for the partial unique index's P2002: two truly simultaneous
 * callers can both pass the reuse-check (nothing existed yet) and both
 * reach `create`, but the database allows only one PENDING row to exist, so
 * the loser catches the violation and reuses the winner's session instead
 * of erroring or duplicating — see `isDuplicatePendingPurchaseConstraintViolation`
 * and the model's schema-drift warning in schema.prisma. A deterministic,
 * per-purchase-row Stripe `idempotencyKey` additionally protects the
 * `session.create` call itself against being retried into two sessions if
 * this function's own network call to Stripe is retried after an
 * ambiguous/lost response — a different, narrower guarantee than the DB
 * constraint (which is what actually prevents two DIFFERENT purchase rows
 * from both reaching Stripe in the first place).
 */
export async function createVolunteerBuyoutCheckout(
  organizationId: string,
  periodId: string,
  householdId: string,
  input: { electionId?: string | null; electionType: PtaVolunteerElectionType; hoursElectedMinutes?: number; coverProcessingCosts?: boolean },
  actor: { userId: string }
): Promise<{ url: string }> {
  if (input.electionType !== "FULL_BUYOUT" && input.electionType !== "PARTIAL_BUYOUT") {
    throw new PtaError("PTA_VALIDATION_ERROR", "Only a buyout election can be checked out — nothing to pay for a volunteer-only election.");
  }

  await assertOwnElection(organizationId, periodId, householdId, input.electionId);
  await assertNotBilled(organizationId, periodId, householdId);

  // Both are read before the price, so that a payment arriving meanwhile is noticed.
  const existingPending = await prisma.ptaVolunteerBuyoutPurchase.findFirst({
    where: { organizationId, requirementPeriodId: periodId, householdId, status: "PENDING" },
  });
  const settledBefore = await settledCount(prisma, organizationId, periodId, householdId);
  const quote = await resolveLockedOrFreshQuote(organizationId, periodId, householdId, input);
  if (quote.totalCents <= 0) {
    throw new PtaError("PTA_VALIDATION_ERROR", "This purchase has no cost to check out.");
  }

  const { stripeConnectedAccountId, accountMode } = await resolveConnectedAccountForCharges(organizationId);
  const stripe = await getStripeForMode(accountMode as "test" | "live");

  const nature = derivePaymentNature({ purpose: "pta-volunteer-buyout" });
  const plan = await resolveCoveragePlan({
    organizationId,
    nature,
    baseCents: quote.totalCents,
    payerOptedIn: input.coverProcessingCosts === true,
  });
  if (existingPending) {
    if (existingPending.providerSessionId) {
      const account = existingPending.stripeConnectedAccountId ?? stripeConnectedAccountId;
      const sessionId = existingPending.providerSessionId;
      const page = await checkingPayment(existingPending, () => readPaymentPage(stripe, account, sessionId));
      const sameChoice =
        existingPending.electionType === quote.electionType &&
        existingPending.hoursElectedMinutes === quote.hoursElectedMinutes &&
        existingPending.coverageAmountCents === plan.coverageCents;
      if (page.state === "open" && page.url && sameChoice) return { url: page.url };
      if (page.state !== "closed") await closePurchasePage({ ...existingPending, stripeConnectedAccountId: account }, stripe);
    } else if (isStarting(existingPending.createdAt)) {
      // A row with no session yet is another request still preparing its
      // checkout. Superseding it would let both requests reach Stripe. Only a
      // row left unattached for longer (a crash before Stripe) is replaced.
      throw tryAgain("Another checkout for this household is already being prepared. Please try again in a moment.");
    }
    await supersedePendingPurchases(organizationId, periodId, householdId, actor, existingPending);
  }
  // With no PENDING row seen, nothing is superseded: a row another request
  // inserts from here on makes the `create` below fail on the partial unique
  // index, and that path reuses the winner's session instead of making one.

  const env = getServerEnv();
  const baseUrl = env.NEXTAUTH_URL.replace(/\/$/, "");

  let purchase;
  try {
    purchase = await withFamilyLock(periodId, householdId, async (tx) => {
      await assertNothingNewPaid(tx, settledBefore, organizationId, periodId, householdId);
      return tx.ptaVolunteerBuyoutPurchase.create({
        data: {
          organizationId,
          electionId: input.electionId ?? null,
          requirementPeriodId: periodId,
          householdId,
          electionType: quote.electionType,
          hoursElectedMinutes: quote.hoursElectedMinutes,
          rateType: quote.electionType === "FULL_BUYOUT" ? "FULL_BUYOUT" : "PER_HOUR",
          rateCents: quote.rateCents,
          baseAmountCents: quote.totalCents,
          coverageAmountCents: plan.coverageCents,
          totalCents: plan.totalCents,
          pricingWindowId: quote.pricingWindowId,
          status: "PENDING",
          paymentMethod: "STRIPE",
          stripeConnectedAccountId,
        },
      });
    });
  } catch (error) {
    if (!isDuplicatePendingPurchaseConstraintViolation(error)) throw error;
    // Lost a genuine concurrent race — some other request's insert won.
    // Never create a second purchase row or a second Stripe session for the
    // same obligation: reuse the winner's session if it has already reached
    // Stripe, otherwise ask this caller to retry rather than silently
    // duplicating or silently superseding a request that may be
    // milliseconds from completing its own checkout.
    const winner = await prisma.ptaVolunteerBuyoutPurchase.findFirst({
      where: { organizationId, requirementPeriodId: periodId, householdId, status: "PENDING" },
    });
    if (winner?.providerSessionId && winner.hoursElectedMinutes === quote.hoursElectedMinutes) {
      const page = await readPaymentPage(stripe, stripeConnectedAccountId, winner.providerSessionId);
      if (page.state === "open" && page.url) return { url: page.url };
    }
    throw new PtaError(
      "PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS",
      "Another checkout for this household is already being prepared. Please try again in a moment."
    );
  }

  let pending, session;
  try {
    pending = await createPendingPayment({
      organizationId,
      contributorUserId: actor.userId,
      paymentPurpose: "pta-volunteer-buyout",
      paymentNature: nature,
      obligationCents: quote.totalCents,
      processingCostCents: plan.coverageCents,
      coverageMode: plan.coverageMode,
      coverageRequired: plan.required,
      coveragePolicyVersion: plan.policyVersion,
      stripeConnectedAccountId,
    });

    session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        expires_at: paymentPageExpiry(),
        payment_intent_data: { metadata: { organizationId, paymentType: "pta-volunteer-buyout" } },
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: quote.electionType === "FULL_BUYOUT" ? "Volunteer Hour Buyout (full)" : "Volunteer Hour Buyout",
                description: "Volunteer Hour Buyout — not a donation or tax-deductible contribution.",
              },
              unit_amount: plan.totalCents,
            },
            quantity: 1,
          },
        ],
        success_url: `${baseUrl}/labs/pta/my-pta?volunteerCheckout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/labs/pta/my-pta?volunteerCheckout=cancelled`,
        metadata: {
          product: "Unestra",
          platformOwner: "APH Technologies, LLC",
          paymentType: "pta-volunteer-buyout",
          organizationId,
          stripeConnectedAccountId,
          buyoutPurchaseId: purchase.id,
          pendingPaymentId: pending.id,
          idempotencyReference: pending.idempotencyReference,
          environment: process.env.NODE_ENV ?? "development",
        },
      },
      // RV-2: a deterministic, per-purchase-row idempotency key — protects
      // this specific `session.create` call against being retried into two
      // sessions if the network call itself is retried after an
      // ambiguous/lost response. This is narrower than, and independent of,
      // the DB constraint above: the constraint is what stops two DIFFERENT
      // purchase rows from both reaching this line for the same obligation.
      { stripeAccount: stripeConnectedAccountId, idempotencyKey: `pta-volunteer-buyout-checkout:${purchase.id}` }
    );
    if (!session.url) throw new Error("Stripe did not return a checkout URL");
  } catch (error) {
    // The family never got this page, so don't make them wait to try again.
    await prisma.ptaVolunteerBuyoutPurchase.updateMany({ where: { id: purchase.id, status: "PENDING" }, data: { status: "FAILED" } });
    throw error;
  }

  await attachStripeSession(pending.id, session.id);
  // Attach only if this is still the family's current purchase. If another
  // attempt replaced it while Stripe was answering, close this page and ask
  // the family to try again, so that they never hold two payable pages.
  const attached = await prisma.ptaVolunteerBuyoutPurchase.updateMany({
    where: { id: purchase.id, status: "PENDING" },
    data: { pendingPaymentId: pending.id, providerSessionId: session.id },
  });
  if (attached.count === 0) {
    await closePaymentPage(stripe, stripeConnectedAccountId, session.id).catch(() => null);
    throw new PtaError(
      "PTA_VOLUNTEER_CHECKOUT_IN_PROGRESS",
      "Another checkout for this household is already being prepared. Please try again in a moment."
    );
  }

  return { url: session.url! };
}

export type RecordPurchaseOutcome = { outcome: "RECORDED" } | { outcome: "ALREADY_RECORDED" } | { outcome: "REJECTED"; reason: string };

/** The two ledger lines of a paid purchase. Posting them again changes nothing: entries are unique per purchase. */
/** officerAnswer: settled by officers because Stripe couldn't be asked; the ledger says so. */
async function postStripePurchaseEntries(purchase: PtaVolunteerBuyoutPurchase, tx?: Prisma.TransactionClient, officerAnswer = false) {
  const entry = {
    organizationId: purchase.organizationId,
    requirementPeriodId: purchase.requirementPeriodId,
    householdId: purchase.householdId,
    approvalStatus: "APPROVED" as const,
    sourceId: purchase.id,
    tx,
  };
  await postLedgerEntry({
    ...entry,
    entryType: "PURCHASE",
    minutes: purchase.hoursElectedMinutes,
    amountCents: purchase.baseAmountCents,
    sourceType: "buyoutPurchase",
    description: `${purchase.electionType === "FULL_BUYOUT" ? "Full" : "Partial"} volunteer hour buyout`,
  });
  await postLedgerEntry({
    ...entry,
    entryType: "PAYMENT_ELECTRONIC",
    amountCents: purchase.totalCents,
    sourceType: "buyoutPurchasePayment",
    description: officerAnswer ? "Volunteer hour buyout payment (Stripe, manually verified by two officers, not confirmed by Stripe)" : "Volunteer hour buyout payment (Stripe)",
  });
}

/**
 * Called from the Stripe Connect webhook after the generic PendingPayment
 * settle step. Never re-quotes — validates the ALREADY-SNAPSHOTTED purchase
 * row against what Stripe actually charged, and records nothing on any
 * mismatch (same rigor as giving's coverage-split cross-check). Idempotent
 * via a compare-and-swap status transition, mirroring
 * settlePendingPaymentBySession's own pattern.
 */
export async function recordVolunteerBuyoutPurchase(input: {
  organizationId: string;
  purchaseId: string;
  amountTotalCents: number;
  stripeConnectedAccountId: string;
  providerPaymentIntentId: string | null;
  providerSessionId: string;
  currency?: string | null;
  /** Only a purchase still waiting: an officer's answer must not undo another officer's "not paid". */
  onlyPending?: boolean;
  /** The amount and account come from an officer's answer, not from Stripe: a mismatch is refused, never reported as money Stripe received. */
  officerAnswer?: boolean;
  /** The answer came from Stripe itself (its message, or the daily check), not from an officer. */
  fromStripe?: boolean;
  /** Saved together with the payment, or not at all. */
  alsoSave?: (tx: Prisma.TransactionClient) => Promise<unknown>;
}): Promise<RecordPurchaseOutcome> {
  const purchase = await prisma.ptaVolunteerBuyoutPurchase.findFirst({ where: { id: input.purchaseId, organizationId: input.organizationId } });
  if (!purchase) return { outcome: "REJECTED", reason: "purchase not found in this organization" };
  if (purchase.status === "COMPLETED" || purchase.status === "REFUNDED") {
    // An earlier attempt may have stopped between completing the purchase and
    // posting it (before both were saved together). Posting again is harmless.
    if (purchase.status === "COMPLETED" && purchase.providerSessionId === input.providerSessionId) await postStripePurchaseEntries(purchase);
    if (input.fromStripe && purchase.providerSessionId === input.providerSessionId) {
      await noteStripeConfirmation({
        ...purchase,
        entityType: "pta_volunteer_buyout_purchase",
        enteredPaymentId: purchase.providerPaymentIntentId,
        stripePaymentId: input.providerPaymentIntentId,
      });
    }
    return { outcome: "ALREADY_RECORDED" };
  }

  // Stripe has the family's money, so an officer must hear about it.
  const reject = async (reason: string): Promise<RecordPurchaseOutcome> => {
    if (input.officerAnswer) return { outcome: "REJECTED", reason };
    await flagPayment({
      organizationId: purchase.organizationId,
      requirementPeriodId: purchase.requirementPeriodId,
      householdId: purchase.householdId,
      description: `Stripe received ${dollars(input.amountTotalCents)} for purchase ${purchase.id}, but it could not be credited (${reason}). Check the payment in Stripe.`,
      sourceType: "buyoutPurchase",
      sourceId: purchase.id,
    });
    return { outcome: "REJECTED", reason };
  };
  if ((input.currency ?? "usd") !== "usd") return reject(`paid in ${input.currency}`);
  if (purchase.totalCents !== input.amountTotalCents) {
    return reject(`paid total ${input.amountTotalCents} != authorized total ${purchase.totalCents}`);
  }
  if (purchase.stripeConnectedAccountId !== input.stripeConnectedAccountId) return reject("connected account mismatch");

  // FAILED is a page that was replaced but paid all the same: the money
  // arrived, so it counts. Everything is saved together or not at all.
  const requiredMinutes = await minutesRequired(purchase);
  const recorded = await withFamilyLock(purchase.requirementPeriodId, purchase.householdId, async (tx) => {
    const updated = await tx.ptaVolunteerBuyoutPurchase.updateMany({
      where: { id: purchase.id, status: { in: input.onlyPending ? ["PENDING"] : ["PENDING", "FAILED"] } },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        providerPaymentIntentId: input.providerPaymentIntentId,
        providerSessionId: input.providerSessionId,
      },
    });
    if (updated.count === 0) return false;

    await postStripePurchaseEntries(purchase, tx, input.officerAnswer);
    await createAuditEvent({
      organizationId: purchase.organizationId,
      action: "pta.volunteer_hours.purchase_completed",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: purchase.id,
      metadata: { hoursElectedMinutes: purchase.hoursElectedMinutes, totalCents: purchase.totalCents },
      tx,
    });
    await flagIfPaidTooMuch(purchase, requiredMinutes, tx);
    await input.alsoSave?.(tx);
    await supersedePendingResolutions(tx, { organizationId: purchase.organizationId, action: "PAYMENT", targetId: purchase.id, reason: "The payment was recorded another way first." });
    return true;
  });
  if (!recorded) {
    // Recorded a moment ago, perhaps by an officer while Stripe's message waited.
    const now = input.fromStripe ? await prisma.ptaVolunteerBuyoutPurchase.findUnique({ where: { id: purchase.id } }) : null;
    if (now && (now.status === "COMPLETED" || now.status === "REFUNDED") && now.providerSessionId === input.providerSessionId) {
      await noteStripeConfirmation({ ...now, entityType: "pta_volunteer_buyout_purchase", enteredPaymentId: now.providerPaymentIntentId, stripePaymentId: input.providerPaymentIntentId });
    }
    return { outcome: "ALREADY_RECORDED" };
  }

  await closeOtherPages(purchase);
  return { outcome: "RECORDED" };
}

export interface RecordOfflinePurchaseInput {
  electionId?: string | null;
  electionType: PtaVolunteerElectionType;
  hoursElectedMinutes?: number;
  paymentMethod: Exclude<PtaVolunteerPurchasePaymentMethod, "STRIPE">;
  reference?: string | null;
  notes?: string | null;
}

/**
 * Admin-recorded offline payment (cash/check/Zelle/CashApp/other) — spec
 * §7/§17. Purchased-hour credit posts only once an authorized administrator
 * records and verifies the payment, exactly like the Stripe path's
 * confirmed-payment requirement. Uses the same lock-timing dispatch as
 * Stripe checkout (`resolveLockedOrFreshQuote`) so a family who elected
 * under an ELECTION-locked window and later pays by check gets the same
 * frozen price they would have gotten through Stripe — there is no reason
 * the payment rail should change which price applies. Falls back to a
 * fresh quote when there's no election or the window is CHECKOUT-locked.
 */
export async function recordOfflineVolunteerBuyoutPurchase(
  organizationId: string,
  periodId: string,
  householdId: string,
  input: RecordOfflinePurchaseInput,
  actor: { userId: string; userEmail?: string | null }
) {
  if (input.electionType !== "FULL_BUYOUT" && input.electionType !== "PARTIAL_BUYOUT") {
    throw new PtaError("PTA_VALIDATION_ERROR", "Only a buyout election can be recorded as a purchase.");
  }
  await assertOwnElection(organizationId, periodId, householdId, input.electionId);
  await assertNotBilled(organizationId, periodId, householdId);
  await supersedePendingPurchases(organizationId, periodId, householdId, actor);

  const settledBefore = await settledCount(prisma, organizationId, periodId, householdId);
  const quote = await resolveLockedOrFreshQuote(organizationId, periodId, householdId, input);

  const purchase = await withFamilyLock(periodId, householdId, async (tx) => {
    await assertNothingNewPaid(tx, settledBefore, organizationId, periodId, householdId);
    // The same entry again within minutes is almost certainly a second press
    // after a lost answer.
    const same = await tx.ptaVolunteerBuyoutPurchase.findFirst({
      where: {
        organizationId,
        requirementPeriodId: periodId,
        householdId,
        status: "COMPLETED",
        paymentMethod: input.paymentMethod,
        hoursElectedMinutes: quote.hoursElectedMinutes,
        offlineReference: input.reference?.trim() || null,
        createdAt: { gte: new Date(Date.now() - 10 * 60_000) },
      },
      select: { id: true },
    });
    if (same) {
      throw tryAgain("This payment was already recorded a few minutes ago. If this is a separate payment, give it its own reference number.");
    }
    const created = await tx.ptaVolunteerBuyoutPurchase.create({
      data: {
        organizationId,
        electionId: input.electionId ?? null,
        requirementPeriodId: periodId,
        householdId,
        electionType: quote.electionType,
        hoursElectedMinutes: quote.hoursElectedMinutes,
        rateType: quote.electionType === "FULL_BUYOUT" ? "FULL_BUYOUT" : "PER_HOUR",
        rateCents: quote.rateCents,
        baseAmountCents: quote.totalCents,
        coverageAmountCents: 0,
        totalCents: quote.totalCents,
        pricingWindowId: quote.pricingWindowId,
        status: "COMPLETED",
        paymentMethod: input.paymentMethod,
        offlineReference: input.reference?.trim() || null,
        offlineNotes: input.notes?.trim() || null,
        recordedByUserId: actor.userId,
        completedAt: new Date(),
      },
    });
    const entry = {
      organizationId,
      requirementPeriodId: periodId,
      householdId,
      approvalStatus: "APPROVED" as const,
      sourceId: created.id,
      tx,
    };
    await postLedgerEntry({
      ...entry,
      entryType: "PURCHASE",
      minutes: created.hoursElectedMinutes,
      amountCents: created.baseAmountCents,
      sourceType: "buyoutPurchase",
      description: `${created.electionType === "FULL_BUYOUT" ? "Full" : "Partial"} volunteer hour buyout (offline)`,
    });
    await postLedgerEntry({
      ...entry,
      entryType: "PAYMENT_OFFLINE",
      amountCents: created.totalCents,
      sourceType: "buyoutPurchasePayment",
      description: `Offline payment (${input.paymentMethod}) recorded by administrator`,
    });
    await createAuditEvent({
      organizationId,
      actorUserId: actor.userId,
      actorEmail: actor.userEmail ?? null,
      action: "pta.volunteer_hours.offline_purchase_recorded",
      entityType: "pta_volunteer_buyout_purchase",
      entityId: created.id,
      metadata: { paymentMethod: input.paymentMethod, totalCents: created.totalCents, hoursElectedMinutes: created.hoursElectedMinutes },
      tx,
    });
    return created;
  });

  await closeOtherPages(purchase);
  return purchase;
}
