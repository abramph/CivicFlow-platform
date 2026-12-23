import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Many gifts paid at the same moment, on a server with few database
 * connections (three is the default on one processor). Each recording needs
 * two connections, so without taking turns they all wait for each other, and
 * every other page with them.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const SECRET = "whsec_gift_burst_fixture";
const GIFTS = 12;

vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getServerEnv: () => ({ STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_TEST_SECRET_KEY: "sk_test_fixture" }),
}));
vi.mock("@/lib/payments/reconciliation", async (original) => ({ ...(await original<Record<string, unknown>>()), captureActualProcessorFee: async () => undefined }));

describe.skipIf(!RUN)("many gifts at once, few database connections", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let POST: (request: Request) => Promise<Response>;
  const tag = `burst${Date.now().toString(36)}`;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL as string);
    url.searchParams.set("connection_limit", "3");
    process.env.DATABASE_URL = url.toString();
    delete process.env.DATABASE_POOL_URL;
    ({ prisma } = await import("@/lib/prisma"));
    ({ POST } = await import("@/app/api/webhooks/stripe-connect/route"));
  });
  afterAll(() => prisma?.$disconnect());

  it.each(["giving", "public-giving"])("records every %s payment the first time, without holding up others", async (paymentType) => {
    const account = `acct_${tag}_${paymentType}`;
    const org = await prisma.organization.create({ data: { slug: `${tag}-${paymentType}`, name: "Fictional Church", primaryVertical: "CHURCH", billingExempt: true } });
    await prisma.orgSettings.create({ data: { organizationId: org.id, contributionsEnabled: true } });
    await prisma.organizationStripeAccount.create({ data: { organizationId: org.id, stripeAccountId: account, accountMode: "test", chargesEnabled: true } });
    const fund = await prisma.fund.create({ data: { organizationId: org.id, name: "General" } });

    const deliver = (n: number) => {
      const id = `${tag}_${paymentType}_${n}`;
      const payload = JSON.stringify({
        id: `evt_${id}`,
        type: "checkout.session.completed",
        account,
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: { object: { id: `cs_${id}`, object: "checkout.session", mode: "payment", payment_status: "paid", amount_total: 2500, currency: "usd", payment_intent: `pi_${id}`, metadata: { organizationId: org.id, paymentType, givingFundId: fund.id, guestName: "Fictional Guest", guestEmail: "guest@example.com" } } },
      });
      return POST(new Request("https://portal.test/x", { method: "POST", headers: { "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET }) }, body: payload }));
    };

    const started = Date.now();
    const answers = Promise.all(Array.from({ length: GIFTS }, (_, n) => deliver(n)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await prisma.organization.count(); // someone opening a page meanwhile
    const waited = Date.now() - started;

    expect((await answers).map((answer) => answer.status)).toEqual(Array(GIFTS).fill(200));
    expect(await prisma.contribution.count({ where: { organizationId: org.id } })).toBe(GIFTS);
    expect(waited).toBeLessThan(3_000);
  }, 60_000);
});
