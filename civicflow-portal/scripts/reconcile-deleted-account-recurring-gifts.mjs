/**
 * READ-ONLY reconciliation: do deleted accounts still have recurring gifts
 * that can charge?
 *
 * Before the account-deletion correction, deleting an account did not cancel
 * the person's recurring gifts (Stripe subscriptions, normally on the
 * organization's connected account). This script finds what that left
 * behind. It NEVER cancels, updates or deletes anything:
 *  - database access is SELECT only, inside a transaction that PostgreSQL
 *    itself is told to treat as read-only (any write would be refused);
 *  - with --verify-stripe it issues Stripe GET requests only
 *    (subscriptions.retrieve). No other Stripe call exists in this file.
 *
 * Output is aggregate by default — counts and totals, no names, emails or
 * card details. --detail adds one line per schedule with internal ids only
 * (schedule id, organization id, Stripe subscription id), which is what an
 * operator needs to act on a decision; it still prints no personal data.
 *
 *   DATABASE_URL=postgresql://...  node scripts/reconcile-deleted-account-recurring-gifts.mjs
 *   ... --verify-stripe      also ask Stripe for each subscription's live status
 *                            (needs STRIPE_SECRET_KEY; STRIPE_TEST_SECRET_KEY for
 *                            test-mode connected accounts)
 *   ... --detail             list affected schedule ids
 *   ... --json               machine-readable output
 *
 * Exit code: 0 = nothing open, 2 = open recurring gifts found for deleted
 * accounts, 1 = the script itself failed.
 */
import { PrismaClient } from "@prisma/client";

const args = new Set(process.argv.slice(2));
const VERIFY = args.has("--verify-stripe");
const DETAIL = args.has("--detail");
const JSON_OUT = args.has("--json");

const OPEN = ["PENDING_SETUP", "ACTIVE", "PAUSED", "PAYMENT_ACTION_REQUIRED", "PAYMENT_FAILED"];
/** Stripe statuses in which a subscription can still take a payment. */
const CHARGEABLE = new Set(["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]);

const prisma = new PrismaClient();

async function loadRows() {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    const schedules = await tx.recurringContributionSchedule.findMany({
      where: { status: { in: OPEN }, contributorUser: { deletedAt: { not: null } } },
      select: {
        id: true,
        organizationId: true,
        status: true,
        amount: true,
        currency: true,
        frequency: true,
        providerSubscriptionId: true,
        stripeConnectedAccountId: true,
        lastSuccessfulContributionAt: true,
        contributorUser: { select: { deletedAt: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    const accountIds = [...new Set(schedules.map((s) => s.stripeConnectedAccountId).filter(Boolean))];
    const accounts = accountIds.length
      ? await tx.organizationStripeAccount.findMany({
          where: { stripeAccountId: { in: accountIds } },
          select: { stripeAccountId: true, accountMode: true },
        })
      : [];
    const deletedAccounts = await tx.user.count({ where: { deletedAt: { not: null } } });
    return { schedules, modes: new Map(accounts.map((a) => [a.stripeAccountId, a.accountMode])), deletedAccounts };
  });
}

async function stripeFor(mode) {
  const key = mode === "test" ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  const Stripe = (await import("stripe")).default;
  return new Stripe(key, { apiVersion: "2024-06-20" });
}

async function providerStatus(schedule, modes, clients) {
  if (!schedule.providerSubscriptionId) return "no_subscription";
  const mode = schedule.stripeConnectedAccountId ? (modes.get(schedule.stripeConnectedAccountId) ?? "live") : "live";
  if (!clients.has(mode)) clients.set(mode, await stripeFor(mode));
  const stripe = clients.get(mode);
  if (!stripe) return `not_checked_no_${mode}_key`;
  try {
    const sub = await stripe.subscriptions.retrieve(
      schedule.providerSubscriptionId,
      schedule.stripeConnectedAccountId ? { stripeAccount: schedule.stripeConnectedAccountId } : undefined
    );
    return sub.status;
  } catch (error) {
    return error?.code === "resource_missing" ? "not_found" : `error:${error?.code ?? error?.type ?? "unknown"}`;
  }
}

function tally(items, key) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

try {
  const { schedules, modes, deletedAccounts } = await loadRows();
  const clients = new Map();
  const rows = [];
  for (const s of schedules) {
    rows.push({
      scheduleId: s.id,
      organizationId: s.organizationId,
      localStatus: s.status,
      amount: Number(s.amount),
      currency: s.currency,
      frequency: s.frequency,
      providerSubscriptionId: s.providerSubscriptionId,
      connectedAccount: s.stripeConnectedAccountId ? "connected" : "platform",
      chargedAfterDeletion:
        Boolean(s.lastSuccessfulContributionAt && s.contributorUser.deletedAt && s.lastSuccessfulContributionAt > s.contributorUser.deletedAt),
      providerStatus: VERIFY ? await providerStatus(s, modes, clients) : "not_checked",
    });
  }

  const chargeable = VERIFY ? rows.filter((r) => CHARGEABLE.has(r.providerStatus)) : [];
  const summary = {
    generatedAt: new Date().toISOString(),
    deletedAccounts,
    openRecurringGiftsOnDeletedAccounts: rows.length,
    organizationsAffected: new Set(rows.map((r) => r.organizationId)).size,
    byLocalStatus: tally(rows, (r) => r.localStatus),
    byFrequency: tally(rows, (r) => r.frequency),
    byAccountContext: tally(rows, (r) => r.connectedAccount),
    withProviderSubscription: rows.filter((r) => r.providerSubscriptionId).length,
    chargedAtLeastOnceAfterDeletion: rows.filter((r) => r.chargedAfterDeletion).length,
    sumOfScheduledAmounts: Math.round(rows.reduce((t, r) => t + r.amount, 0) * 100) / 100,
    providerVerified: VERIFY,
    ...(VERIFY
      ? { byProviderStatus: tally(rows, (r) => r.providerStatus), stillChargeableAtProvider: chargeable.length }
      : {}),
  };

  if (JSON_OUT) {
    console.log(JSON.stringify({ summary, ...(DETAIL ? { schedules: rows } : {}) }, null, 2));
  } else {
    console.log("Recurring gifts on deleted accounts — read-only reconciliation");
    for (const [k, v] of Object.entries(summary)) console.log(`  ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
    if (DETAIL) {
      console.log("\n  schedule id | organization id | local status | provider status | subscription id | charged after deletion");
      for (const r of rows) {
        console.log(`  ${r.scheduleId} | ${r.organizationId} | ${r.localStatus} | ${r.providerStatus} | ${r.providerSubscriptionId ?? "-"} | ${r.chargedAfterDeletion}`);
      }
    }
    if (rows.length === 0) console.log("\n  Nothing to do: no deleted account has an open recurring gift.");
    else console.log("\n  Nothing was changed. Cancelling any of these is a separate, authorized step.");
  }
  process.exitCode = rows.length === 0 ? 0 : 2;
} catch (error) {
  console.error("reconciliation failed:", error?.message ?? error);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
