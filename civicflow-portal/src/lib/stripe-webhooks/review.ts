import type Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createAuditEvent } from "@/lib/audit";
import { EVENT_LEASE_MS } from "./ledger";

/**
 * The Stripe events a person has to look at, and what a platform
 * administrator may do about them. Used by /admin/platform/stripe-events.
 *
 *  - FAILED: processing raised an error. Stripe and the stripe-events job
 *    try again by themselves; an administrator may try again now.
 *  - NEEDS_REVIEW: handled, but something didn't match our records, so
 *    nothing (or not everything) was recorded. A person decides.
 *  - PROCESSING past its lease: a worker stopped in the middle.
 *
 * Nothing here changes anything at Stripe. Trying again reads the event
 * afresh from Stripe and runs the same repeatable handler as the webhook, so
 * money already recorded is never recorded twice (see ledger.ts recordOnce).
 * Every action is written to the audit log with the administrator's name.
 */

export class StripeEventReviewError extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
    this.name = "StripeEventReviewError";
  }
}

const OPEN_FILTER = (now: Date): Prisma.StripeWebhookEventWhereInput => ({
  resolvedAt: null,
  OR: [{ status: "FAILED" }, { status: "NEEDS_REVIEW" }, { status: "PROCESSING", leaseExpiresAt: { lt: now } }],
});

export type StripeEventFilter = "open" | "failed" | "needs_review" | "stuck" | "resolved";

function whereFor(filter: StripeEventFilter, now: Date): Prisma.StripeWebhookEventWhereInput {
  switch (filter) {
    case "failed":
      return { resolvedAt: null, status: "FAILED" };
    case "needs_review":
      return { resolvedAt: null, status: "NEEDS_REVIEW" };
    case "stuck":
      return { resolvedAt: null, status: "PROCESSING", leaseExpiresAt: { lt: now } };
    case "resolved":
      return { resolvedAt: { not: null } };
    default:
      return OPEN_FILTER(now);
  }
}

export async function getStripeEventSummary(now: Date = new Date()) {
  const [failed, needsReview, stuck, oldestOpen] = await Promise.all([
    prisma.stripeWebhookEvent.count({ where: whereFor("failed", now) }),
    prisma.stripeWebhookEvent.count({ where: whereFor("needs_review", now) }),
    prisma.stripeWebhookEvent.count({ where: whereFor("stuck", now) }),
    prisma.stripeWebhookEvent.findFirst({ where: OPEN_FILTER(now), orderBy: { eventCreatedAt: "asc" }, select: { eventCreatedAt: true, updatedAt: true } }),
  ]);
  return { failed, needsReview, stuck, open: failed + needsReview + stuck, oldestOpenAt: oldestOpen?.eventCreatedAt ?? oldestOpen?.updatedAt ?? null };
}

export async function listStripeEvents(filter: StripeEventFilter, page = 1, pageSize = 25, now: Date = new Date()) {
  const where = whereFor(filter, now);
  const [total, rows] = await Promise.all([
    prisma.stripeWebhookEvent.count({ where }),
    prisma.stripeWebhookEvent.findMany({
      where,
      orderBy: [{ eventCreatedAt: "desc" }, { updatedAt: "desc" }],
      skip: (Math.max(page, 1) - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        stripeEventId: true,
        type: true,
        source: true,
        status: true,
        attempts: true,
        lastError: true,
        eventCreatedAt: true,
        updatedAt: true,
        leaseExpiresAt: true,
        organizationId: true,
        stripeAccountId: true,
        resolvedAt: true,
        resolvedByUserId: true,
        resolutionNote: true,
      },
    }),
  ]);
  const orgIds = [...new Set(rows.map((row) => row.organizationId).filter((id): id is string => Boolean(id)))];
  const orgs = orgIds.length
    ? await prisma.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } })
    : [];
  const names = new Map(orgs.map((org) => [org.id, org.name]));
  return {
    total,
    rows: rows.map((row) => ({ ...row, organizationName: row.organizationId ? (names.get(row.organizationId) ?? null) : null })),
  };
}

type Actor = { userId: string; email?: string | null };

/** The audit log links to an organization only if it still exists (an event
 *  can name one that has been deleted); the id is kept in the details. */
async function auditOrganization(organizationId: string | null) {
  if (!organizationId) return null;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
  return org?.id ?? null;
}

/**
 * Processes one event again now. An event that needed review is handed back
 * to processing first: if the reason has gone (the gift's setup has arrived,
 * the account has been connected), it is recorded once; if not, it returns to
 * the review list with the reason.
 */
export async function retryStripeEventNow(id: string, actor: Actor, client?: Stripe) {
  const row = await prisma.stripeWebhookEvent.findUnique({ where: { id } });
  if (!row) throw new StripeEventReviewError("Event not found.", 404);
  if (row.resolvedAt) throw new StripeEventReviewError("This event has been marked resolved. Nothing was done.");
  if (row.status === "PROCESSED") throw new StripeEventReviewError("This event has already been processed. Nothing was done.");
  if (row.status === "PROCESSING" && row.leaseExpiresAt && row.leaseExpiresAt > new Date()) {
    throw new StripeEventReviewError("This event is being processed right now. Try again in a few minutes.");
  }
  if (row.status === "NEEDS_REVIEW") {
    // Hand it back for processing; only one administrator can do so.
    const handed = await prisma.stripeWebhookEvent.updateMany({
      where: { id, status: "NEEDS_REVIEW", resolvedAt: null },
      data: { status: "FAILED", leaseExpiresAt: null },
    });
    if (handed.count !== 1) throw new StripeEventReviewError("Someone else acted on this event just now. Reload the list.");
  }

  const before = row.status;
  const { processStoredEvent } = await import("./recovery");
  let outcome: string;
  try {
    outcome = (await processStoredEvent(row, client)).outcome;
  } catch (error) {
    outcome = "unreadable";
    // Put it back where it was, so it stays on the list.
    await prisma.stripeWebhookEvent.updateMany({
      where: { id, status: "FAILED" },
      data: { status: before === "NEEDS_REVIEW" ? "NEEDS_REVIEW" : "FAILED", lastError: `Could not be read from Stripe: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}` },
    });
  }
  const after = await prisma.stripeWebhookEvent.findUnique({ where: { id }, select: { status: true, lastError: true } });
  await createAuditEvent({
    organizationId: await auditOrganization(row.organizationId),
    actorUserId: actor.userId,
    actorEmail: actor.email ?? null,
    action: "stripe_event.retry",
    entityType: "stripe_webhook_event",
    entityId: row.id,
    metadata: { stripeEventId: row.stripeEventId, type: row.type, organizationId: row.organizationId, before, outcome, after: after?.status ?? null },
  });
  return { outcome, status: after?.status ?? null, reason: after?.lastError ?? null };
}

/**
 * Records that a person has dealt with an event (for example: refunded the
 * donor by hand, or confirmed the event wasn't ours). The event keeps its
 * status and reason; the note says what was done. Changes no payment.
 */
export async function resolveStripeEvent(id: string, actor: Actor, note: string) {
  const text = note.trim();
  if (text.length < 10) throw new StripeEventReviewError("Say in a sentence what was done (at least 10 characters).", 400);
  const row = await prisma.stripeWebhookEvent.findUnique({ where: { id } });
  if (!row) throw new StripeEventReviewError("Event not found.", 404);
  if (row.status === "PROCESSED") throw new StripeEventReviewError("This event was processed; there is nothing to resolve.");
  // Never while an attempt may still be recording it: it could record a
  // payment the note says was handled by hand.
  const now = new Date();
  if (row.status === "PROCESSING" && row.leaseExpiresAt && row.leaseExpiresAt > now) {
    throw new StripeEventReviewError("This event is being processed right now. Wait a few minutes and reload the list.");
  }
  const done = await prisma.stripeWebhookEvent.updateMany({
    where: {
      id,
      resolvedAt: null,
      OR: [{ status: { in: ["FAILED", "NEEDS_REVIEW"] } }, { status: "PROCESSING", OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] }],
    },
    data: { resolvedAt: new Date(), resolvedByUserId: actor.userId, resolutionNote: text.slice(0, 1000) },
  });
  if (done.count !== 1) throw new StripeEventReviewError("This event was already resolved or has changed. Reload the list.");
  await createAuditEvent({
    organizationId: await auditOrganization(row.organizationId),
    actorUserId: actor.userId,
    actorEmail: actor.email ?? null,
    action: "stripe_event.resolve",
    entityType: "stripe_webhook_event",
    entityId: row.id,
    metadata: { stripeEventId: row.stripeEventId, type: row.type, organizationId: row.organizationId, status: row.status, note: text.slice(0, 1000) },
  });
  return { ok: true };
}

/** For tests: an event older than the lease counts as stopped. */
export const STUCK_AFTER_MS = EVENT_LEASE_MS;
