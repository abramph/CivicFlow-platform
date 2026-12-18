import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { CONNECT_EVENT_TYPES, processConnectEvent } from "./connect-events";
import { handleStripeEvent } from "./ledger";
import { PLATFORM_EVENT_TYPES, processPlatformEvent } from "./platform-events";
import { interpretSubscription } from "./sync-subscription";

/**
 * Finding and repairing what webhooks missed. Stripe redelivers a failed event
 * for about three days and keeps events for thirty; these jobs cover outages
 * longer than its retries and events that never reached us. They only read
 * from Stripe. Nothing here creates, changes or cancels anything there.
 */

const RETRY_AFTER_MS = 15 * 60 * 1000;
const MAX_RETRY_GAP_MS = 12 * 60 * 60 * 1000;
/** 15 minutes, doubling to twice a day for as long as Stripe keeps the event. */
const retryGap = (attempts: number) => Math.min(RETRY_AFTER_MS * 2 ** Math.min(attempts - 1, 10), MAX_RETRY_GAP_MS);
const DAY_MS = 24 * 60 * 60 * 1000;
/** Stripe keeps events for 30 days. */
const EVENT_RETENTION_MS = 29 * DAY_MS;

async function platformStripe(): Promise<Stripe> {
  const { getStripe } = await import("@/lib/stripe");
  return getStripe();
}

/**
 * Processes a stored event again, reading it afresh from Stripe (never from
 * our copy, which keeps no payload). A connected-account event is read under
 * that account and handled for the organization our own records give it.
 */
export async function processStoredEvent(
  row: { stripeEventId: string; source: string; stripeAccountId: string | null },
  client?: Stripe
) {
  if (row.source === "connect") {
    const account = row.stripeAccountId
      ? await prisma.organizationStripeAccount.findUnique({ where: { stripeAccountId: row.stripeAccountId } })
      : null;
    if (!account) throw new Error("The connected account is no longer known");
    const { getStripeForMode } = await import("@/lib/payments/stripe-connect");
    const stripe = client ?? (await getStripeForMode((account.accountMode as "test" | "live") ?? "live"));
    const event = await stripe.events.retrieve(row.stripeEventId, {}, { stripeAccount: account.stripeAccountId });
    return handleStripeEvent({ ...event, account: account.stripeAccountId } as Stripe.Event, "connect", (context) => processConnectEvent(context, account), {
      organizationId: account.organizationId,
    });
  }
  const stripe = client ?? (await platformStripe());
  const event = await stripe.events.retrieve(row.stripeEventId);
  return handleStripeEvent(event, "platform", (context) => processPlatformEvent(context, stripe));
}

/** Takes up failed and interrupted events again, reading each afresh from Stripe. */
export async function retryFailedStripeEvents(limit = 50, client?: Stripe) {
  const now = Date.now();
  const waiting = await prisma.stripeWebhookEvent.findMany({
    where: {
      updatedAt: { lt: new Date(now - RETRY_AFTER_MS) },
      resolvedAt: null,
      eventCreatedAt: { gte: new Date(now - EVENT_RETENTION_MS) },
      OR: [{ status: "FAILED" }, { status: "PROCESSING", leaseExpiresAt: { lt: new Date(now) } }],
    },
    orderBy: { eventCreatedAt: "asc" },
    take: 1000,
  });
  const rows = waiting.filter((row) => now - row.updatedAt.getTime() >= retryGap(row.attempts)).slice(0, limit);
  let recovered = 0;
  let stillFailing = 0;
  for (const row of rows) {
    try {
      const outcome = await processStoredEvent(row, client);
      if (outcome.outcome === "failed") stillFailing += 1;
      else recovered += 1;
    } catch (error) {
      stillFailing += 1;
      // Could not even be read back; count it, so the gap before the next try grows.
      await prisma.stripeWebhookEvent.updateMany({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      console.error(
        JSON.stringify({ event: "stripe_event_retry_failed", stripeEventId: row.stripeEventId, error: error instanceof Error ? error.message : String(error) })
      );
    }
  }
  return { found: rows.length, recovered, stillFailing };
}

/**
 * Processes events of the last few days that Stripe has and we never
 * received. Unestra's own account only: each organization's connected account
 * would need its own listing.
 */
export async function recoverMissedPlatformEvents(days = 3, client?: Stripe) {
  const stripe = client ?? (await platformStripe());
  const now = Date.now();
  let checked = 0;
  let recovered = 0;
  let failed = 0;
  for await (const event of stripe.events.list({
    types: [...PLATFORM_EVENT_TYPES],
    // Not the last quarter of an hour: those may still be on their way.
    created: { gte: Math.floor((now - days * DAY_MS) / 1000), lte: Math.floor((now - RETRY_AFTER_MS) / 1000) },
    limit: 100,
  })) {
    if (++checked > 2000) break;
    const known = await prisma.stripeWebhookEvent.count({ where: { stripeEventId: event.id } });
    if (known > 0) continue;
    const { outcome } = await handleStripeEvent(event, "platform", (context) => processPlatformEvent(context, stripe));
    if (outcome === "failed") failed += 1;
    else recovered += 1;
  }
  return { checked, recovered, failed };
}

/**
 * The same for each organization's own (connected) Stripe account: events of
 * the last few days that Stripe has and we never received, for example a lost
 * notice that a recurring gift was set up or paid. Each account is listed with
 * its own credentials scope (the stripeAccount header), so one organization's
 * events are never processed as another's. Only reads from Stripe.
 */
export async function recoverMissedConnectEvents(days = 3, clientForMode?: (mode: "test" | "live") => Promise<Stripe>) {
  const now = Date.now();
  const accounts = await prisma.organizationStripeAccount.findMany({
    where: { disabledAt: null, detailsSubmitted: true },
    select: { organizationId: true, stripeAccountId: true, accountMode: true },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  let checked = 0;
  let recovered = 0;
  let failed = 0;
  let unreadable = 0;
  for (const account of accounts) {
    const mode = (account.accountMode as "test" | "live") ?? "live";
    let stripe: Stripe;
    try {
      stripe = clientForMode ? await clientForMode(mode) : await (await import("@/lib/payments/stripe-connect")).getStripeForMode(mode);
    } catch {
      unreadable += 1;
      continue;
    }
    try {
      for await (const event of stripe.events.list(
        {
          types: [...CONNECT_EVENT_TYPES],
          created: { gte: Math.floor((now - days * DAY_MS) / 1000), lte: Math.floor((now - RETRY_AFTER_MS) / 1000) },
          limit: 100,
        },
        { stripeAccount: account.stripeAccountId }
      )) {
        if (++checked > 2000) break;
        if ((await prisma.stripeWebhookEvent.count({ where: { stripeEventId: event.id } })) > 0) continue;
        // Stripe sets event.account on connected-account events; an event
        // listed under this account that names another must not be used.
        if (event.account && event.account !== account.stripeAccountId) continue;
        const scoped = { ...event, account: account.stripeAccountId } as Stripe.Event;
        const { outcome } = await handleStripeEvent(scoped, "connect", (context) => processConnectEvent(context, account), { organizationId: account.organizationId });
        if (outcome === "failed") failed += 1;
        else recovered += 1;
      }
    } catch (error) {
      unreadable += 1;
      console.error(JSON.stringify({ event: "stripe_connect_recovery_list_failed", stripeAccountId: account.stripeAccountId, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return { accounts: accounts.length, checked, recovered, failed, unreadable };
}

/**
 * Compares what we believe about each subscription with what Stripe says and
 * reports differences. It changes nothing: the differences left behind by
 * events lost before the ledger existed should be looked at by a person first.
 */
export async function reportSubscriptionDrift(limit = 1000, client?: Stripe) {
  const stripe = client ?? (await platformStripe());
  const rows = await prisma.subscription.findMany({
    where: { stripeSubscriptionId: { not: null } },
    orderBy: { updatedAt: "desc" },
    take: limit,
    include: { organization: { select: { smsSettings: { select: { smsAddOnActive: true } } } } },
  });
  // An organization's text add-on belongs to its current subscription; older
  // ones must not be compared with it.
  const current = new Set<string>();
  const seen = new Set<string>();
  for (const row of [...rows].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))) {
    if (!seen.has(row.organizationId)) current.add(row.id);
    seen.add(row.organizationId);
  }
  let checked = 0;
  let unreadable = 0;
  const drifted: { organizationId: string; stripeSubscriptionId: string; fields: string[] }[] = [];
  for (const row of rows) {
    const id = row.stripeSubscriptionId as string;
    let actual;
    try {
      actual = interpretSubscription(await stripe.subscriptions.retrieve(id));
    } catch {
      if (row.status !== "cancelled") unreadable += 1;
      continue;
    }
    checked += 1;
    const fields = [
      actual.status !== row.status ? "status" : null,
      actual.plan !== row.plan ? "plan" : null,
      current.has(row.id) && (Boolean(actual.smsItem) && actual.status !== "cancelled") !== (row.organization.smsSettings?.smsAddOnActive ?? false) ? "textAddOn" : null,
    ].filter((field): field is string => field !== null);
    if (fields.length > 0) drifted.push({ organizationId: row.organizationId, stripeSubscriptionId: id, fields });
  }
  for (const item of drifted) console.error(JSON.stringify({ event: "stripe_subscription_drift", ...item }));
  if (drifted.length > 0) {
    const Sentry = await import("@sentry/nextjs");
    Sentry.captureMessage(`${drifted.length} subscription(s) differ from Stripe`, { level: "error", extra: { drifted: drifted.slice(0, 20) } });
  }
  return { checked, drifted, unreadable };
}
