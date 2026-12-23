import { randomUUID } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";

/**
 * The record of every Stripe event we have accepted.
 *
 *   (new) ──▶ PROCESSING ──▶ PROCESSED | NEEDS_REVIEW
 *                 │  ▲
 *                 ▼  │ Stripe's own retry, or the stripe-events job
 *               FAILED
 *
 * An event counts as a duplicate only once it has been handled. A failed or
 * interrupted one is taken up again when Stripe redelivers it.
 *
 * Because an event can now be processed more than once, every handler must be
 * repeatable: money is recorded through recordOnce(), everything else sets a
 * state rather than adding to it.
 */

export const EVENT_LEASE_MS = 5 * 60 * 1000;

export type StripeEventSource = "platform" | "connect";

export interface StripeEventContext {
  event: Stripe.Event;
  /** Marks the event for a person to look at: it was handled without an error
   *  but something did not match our records. Never include personal details. */
  review(reason: string): void;
}

/** How long an event may wait for another one it depends on. Shorter than
 *  the three days Stripe keeps retrying, so that a person does get told. */
const WAIT_FOR_RELATED_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * The event refers to something we have not recorded, which an event still on
 * its way (Stripe promises no order) or waiting for a retry may yet bring.
 * Fails this attempt so that it is tried again; after two days it is
 * handed to a person instead.
 */
export function waitForRelatedEvent(context: StripeEventContext, what: string): void {
  if (Date.now() - context.event.created * 1000 < WAIT_FOR_RELATED_MS) throw new Error(`Waiting: ${what}`);
  context.review(what);
}

type Claim = { outcome: "claimed"; token: string } | { outcome: "duplicate" } | { outcome: "in_progress" };

/** The organization an event is about, for the list of events that need a
 *  person. A connected account's organization comes from our own records; a
 *  platform event's from the metadata our own checkout wrote. */
function organizationHint(event: Stripe.Event): string | null {
  const object = event.data?.object as { metadata?: Record<string, string> | null } | undefined;
  const value = object?.metadata?.organizationId;
  return typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;
}

async function claimEvent(event: Stripe.Event, source: StripeEventSource, organizationId: string | null): Promise<Claim> {
  const token = randomUUID();
  const leaseExpiresAt = new Date(Date.now() + EVENT_LEASE_MS);
  const inserted = await prisma.stripeWebhookEvent.createMany({
    data: [
      {
        stripeEventId: event.id,
        type: event.type,
        source,
        stripeAccountId: event.account ?? null,
        status: "PROCESSING",
        claimToken: token,
        leaseExpiresAt,
        eventCreatedAt: event.created ? new Date(event.created * 1000) : null,
        organizationId,
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return { outcome: "claimed", token };

  const taken = await prisma.stripeWebhookEvent.updateMany({
    where: {
      stripeEventId: event.id,
      // An event a person has marked resolved is never processed again: they
      // may have settled it by hand.
      resolvedAt: null,
      OR: [{ status: "FAILED" }, { status: "PROCESSING", leaseExpiresAt: { lt: new Date() } }],
    },
    data: { status: "PROCESSING", claimToken: token, leaseExpiresAt, attempts: { increment: 1 } },
  });
  if (taken.count === 1) return { outcome: "claimed", token };

  const row = await prisma.stripeWebhookEvent.findUnique({ where: { stripeEventId: event.id }, select: { status: true } });
  return { outcome: row?.status === "PROCESSING" ? "in_progress" : "duplicate" };
}

/** Error text for the ledger. Database errors can quote row values, so only their code is kept. */
function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof Error && error.name.startsWith("Prisma")) return `Database error${typeof code === "string" ? ` ${code}` : ""}`;
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

export type StripeEventOutcome = { outcome: "processed" | "needs_review" | "duplicate" | "in_progress" } | { outcome: "failed"; error: unknown };

export async function handleStripeEvent(
  event: Stripe.Event,
  source: StripeEventSource,
  handler: (context: StripeEventContext) => Promise<void>,
  options: { organizationId?: string | null } = {}
): Promise<StripeEventOutcome> {
  const claim = await claimEvent(event, source, options.organizationId ?? organizationHint(event));
  if (claim.outcome !== "claimed") return { outcome: claim.outcome };

  const mine = { stripeEventId: event.id, claimToken: claim.token };
  const reviews: string[] = [];
  try {
    await handler({ event, review: (reason) => void reviews.push(reason) });
  } catch (error) {
    // Ids and the message only, never the payload.
    console.error(
      JSON.stringify({
        event: source === "connect" ? "stripe_connect_webhook_processing_failed" : "stripe_webhook_processing_failed",
        stripeEventType: event.type,
        stripeEventId: event.id,
        ...(event.account ? { stripeAccountId: event.account } : {}),
        error: describeError(error),
      })
    );
    Sentry.captureMessage(`Stripe event could not be processed (${event.type})`, {
      level: "error",
      tags: { stripeEventType: event.type, source },
      extra: { stripeEventId: event.id, reason: describeError(error) },
    });
    await prisma.stripeWebhookEvent
      .updateMany({ where: mine, data: { status: "FAILED", leaseExpiresAt: null, lastError: describeError(error) } })
      // If even this fails the lease runs out and the event can be taken up again.
      .catch(() => undefined);
    return { outcome: "failed", error };
  }

  // Outside the try: the work is done, so a failure here must surface as an
  // error to Stripe (which retries a repeatable handler), not as FAILED work.
  await prisma.stripeWebhookEvent.updateMany({
    where: mine,
    data: {
      status: reviews.length > 0 ? "NEEDS_REVIEW" : "PROCESSED",
      processedAt: new Date(),
      leaseExpiresAt: null,
      lastError: reviews.length > 0 ? reviews.join("; ").slice(0, 300) : null,
    },
  });
  if (reviews.length > 0) {
    Sentry.captureMessage(`Stripe event needs review (${event.type})`, {
      level: "warning",
      tags: { stripeEventType: event.type, source },
      extra: { stripeEventId: event.id, reason: reviews.join("; ") },
    });
  }
  return { outcome: reviews.length > 0 ? "needs_review" : "processed" };
}

/**
 * Keeps an event that can't be processed at all, for a person to look at,
 * instead of refusing it. Refused events are retried by Stripe for three days
 * and then lost, and a steady stream of refusals can make Stripe switch the
 * endpoint off. Used when a connected account isn't one we know.
 */
export async function keepForReview(event: Stripe.Event, source: StripeEventSource, reason: string): Promise<StripeEventOutcome> {
  const inserted = await prisma.stripeWebhookEvent.createMany({
    data: [
      {
        stripeEventId: event.id,
        type: event.type,
        source,
        stripeAccountId: event.account ?? null,
        status: "NEEDS_REVIEW",
        processedAt: new Date(),
        lastError: reason.slice(0, 300),
        eventCreatedAt: event.created ? new Date(event.created * 1000) : null,
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 0) return { outcome: "duplicate" };
  console.error(JSON.stringify({ event: "stripe_event_kept_for_review", stripeEventId: event.id, stripeEventType: event.type, source, reason }));
  Sentry.captureMessage(`Stripe event needs review (${event.type})`, { level: "warning", tags: { stripeEventType: event.type, source }, extra: { stripeEventId: event.id, reason } });
  return { outcome: "needs_review" };
}

/** The HTTP answer Stripe needs: anything but 2xx makes it deliver the event again. */
export function stripeEventResponse(result: StripeEventOutcome): Response {
  switch (result.outcome) {
    case "processed":
    case "needs_review":
      return Response.json({ ok: true });
    case "duplicate":
      return Response.json({ ok: true, duplicate: true });
    case "in_progress":
      // Not 200: if the worker holding it dies, Stripe must still come back.
      return Response.json({ ok: false, error: "This event is already being processed" }, { status: 409 });
    case "failed":
      return Response.json({ ok: false, error: "Webhook processing failed" }, { status: 500 });
  }
}

/**
 * Records something exactly once per key, however many times it is asked.
 * The key is stored in the same transaction as the record, so either both
 * exist or neither does.
 */
export async function recordOnce(
  key: string,
  stripeEventId: string,
  record: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      const marker = await tx.stripeProcessedEffect.createMany({ data: [{ key, stripeEventId }], skipDuplicates: true });
      if (marker.count === 0) return false;
      await record(tx);
      return true;
    },
    { timeout: 20_000, maxWait: 10_000 }
  );
}

/**
 * Runs `work` while holding a database lock on `key`, so two attempts at the
 * same payment (a stalled one whose lease ran out and its retry, Stripe's
 * redelivery, the job or "Try again") run one after the other: the second
 * then finds the first one's record and adds nothing. For recorders that
 * check for an existing row and then insert, outside recordOnce().
 *
 * The lock lives in its own short transaction on one connection; `work` uses
 * the ordinary client and finishes before the lock is let go. That makes two
 * connections per piece of work, so only one piece runs at a time in this
 * process: as many at once as there are connections would each hold one and
 * wait for a second, and the whole site with them.
 */
export function serializeOn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const turn = (turns.__unestraStripeTurn ?? Promise.resolve()).then(() => holdingLock(key, work));
  turns.__unestraStripeTurn = turn.catch(() => {});
  return turn;
}

// Global like the database client: Next.js can load this file more than once.
const turns = globalThis as typeof globalThis & { __unestraStripeTurn?: Promise<unknown> };

async function holdingLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe-effect:${key}`}, 0))`;
      result = await work();
    },
    { timeout: 120_000, maxWait: 30_000 }
  );
  return result as T;
}

/** The oldest unpaid charge, locked so that two payments arriving together
 *  cannot both be applied to the same starting balance. */
export async function lockOldestOpenCharge(tx: Prisma.TransactionClient, organizationId: string, memberId: string) {
  await tx.$queryRaw`
    SELECT "id" FROM "DuesCharge"
    WHERE "organizationId" = ${organizationId} AND "memberId" = ${memberId} AND "status" IN ('PENDING', 'PARTIAL')
    ORDER BY "dueDate" ASC LIMIT 1 FOR UPDATE`;
  return tx.duesCharge.findFirst({
    where: { organizationId, memberId, status: { in: ["PENDING", "PARTIAL"] } },
    orderBy: [{ dueDate: "asc" }],
  });
}

/** The member a payment names, or null if it isn't (or is no longer) ours. */
export async function currentMemberId(organizationId: string, memberId: string | null | undefined): Promise<string | null> {
  if (!memberId) return null;
  const member = await prisma.orgMember.findFirst({ where: { id: memberId, organizationId }, select: { id: true } });
  return member?.id ?? null;
}

/** Campaign and event a contribution names, dropping any deleted since checkout. */
export async function currentContributionTargets(
  tx: Prisma.TransactionClient,
  organizationId: string,
  metadata: Record<string, string> | null | undefined
) {
  const [campaign, event] = await Promise.all([
    metadata?.campaignId ? tx.campaign.findFirst({ where: { id: metadata.campaignId, organizationId }, select: { id: true } }) : null,
    metadata?.eventId ? tx.event.findFirst({ where: { id: metadata.eventId, organizationId }, select: { id: true } }) : null,
  ]);
  return { campaignId: campaign?.id ?? null, eventId: event?.id ?? null };
}
