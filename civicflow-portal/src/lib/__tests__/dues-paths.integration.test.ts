import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The same rules on every way a dues payment arrives, dues receipts, repeated
 * contributions, periods on any server clock, and card payments of dues that
 * can't be started. Real database, made-up people, nothing leaves the machine.
 *
 * Skipped by default. Run with DATABASE_URL (a local test database) and
 * HOA_RUN_DB_INTEGRATION_TEST=1.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown>, mail: "off" as "off" | "sent" | "fails", mails: [] as Record<string, unknown>[], sessions: 0, cardDues: undefined as string | undefined }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/env", async (original) => ({
  ...(await original<object>()),
  isCardDuesEnabled: () => !state.cardDues || state.cardDues === "true",
  getServerEnv: () => ({ NEXTAUTH_URL: "http://localhost:3420", STRIPE_SECRET_KEY: "sk_test_fixture" }),
}));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<object>()),
  sendEmail: async () => ({ sent: false, skipped: true }),
  sendReceiptEmail: async (mail: Record<string, unknown>) => {
    if (state.mail === "fails") throw new Error("no connection");
    state.mails.push(mail);
    return state.mail === "sent" ? { ok: true, sent: true } : { ok: true, sent: false, skipped: true };
  },
}));
vi.mock("@/lib/payments/stripe-connect", async (original) => ({
  ...(await original<object>()),
  resolveConnectedAccountForCharges: async () => ({ stripeConnectedAccountId: "acct_fixture", accountMode: "test" }),
  getStripeForMode: async () => ({ checkout: { sessions: { create: async () => ({ id: `cs_paths_${Date.now()}_${(state.sessions += 1)}`, url: "https://checkout.example.test/" }) } } }),
}));
vi.mock("@/lib/member-web-session", async (original) => ({ ...(await original<object>()), requireMemberWebSession: async () => state.session }));

describe.skipIf(!RUN)("every way a dues payment arrives", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let organizationId = "";
  let userId = "";
  const stamp = `${Date.now()}`;
  let n = 0;
  const json = (body: unknown) => new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = async (response: Response) => ({ status: response.status, body: await response.json() });

  async function family(email?: string) {
    n += 1;
    const member = await prisma.orgMember.create({ data: { organizationId, firstName: "Kim", lastName: `Made-up ${n}`, email } });
    const account = await prisma.duesAccount.create({ data: { organizationId, memberId: member.id, name: "Dues", frequency: "annual" } });
    const household = await prisma.ptaHousehold.create({ data: { organizationId, displayName: `Made-up household ${n}`, schoolYear: "2026-2027", orgMemberId: member.id } });
    if (email) await prisma.ptaHouseholdAdult.create({ data: { organizationId, householdId: household.id, name: "Kim Made-up", email } });
    const charge = (amountDue: number, month: number) =>
      prisma.duesCharge.create({ data: { organizationId, memberId: member.id, duesAccountId: account.id, amountDue, dueDate: new Date(Date.UTC(2026, month, 1, 12)), periodStart: new Date(Date.UTC(2026, month, 1)), periodEnd: new Date(Date.UTC(2026, month, 28)) } });
    return { memberId: member.id as string, accountId: account.id as string, householdId: household.id as string, charge };
  }
  const paid = async (id: string) => Number((await prisma.duesCharge.findUnique({ where: { id } })).amountPaid);

  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    organizationId = (await prisma.organization.create({ data: { slug: `dues-paths-${stamp}`, name: "Paths PTA", billingExempt: true, primaryVertical: "PTA" } })).id;
    await prisma.orgSettings.create({ data: { organizationId, timezone: "America/New_York", gracePeriodDays: 0, delinquentAfterMonths: 1, autoMarkDelinquent: true } });
    userId = (await prisma.user.create({ data: { email: `paths-${stamp}@example.test`, passwordHash: "x" } })).id;
    await prisma.organizationMembership.create({ data: { userId, organizationId, role: "FINANCE", status: "active" } });
    state.session = { userId, userEmail: "treasurer@example.test", organizationId, role: "FINANCE", user: { id: userId } };
  });
  beforeEach(() => { state.mail = "off"; state.mails = []; state.cardDues = undefined; });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  type Family = Awaited<ReturnType<typeof family>>;
  const ways: Record<string, (who: Family, chargeId: string, confirmOverpayment?: boolean) => Promise<Response>> = {
    "staff form": async (who, duesChargeId, confirmOverpayment) =>
      (await import("@/app/api/dues/payments/route")).POST(json({ memberId: who.memberId, duesChargeId, amount: 70, method: "CASH", paymentDate: "2026-03-05T12:00:00.000Z", confirmOverpayment })),
    "household form": async (who, chargeId, confirmOverpayment) =>
      (await import("@/app/api/labs/pta/households/[householdId]/dues/[chargeId]/payments/route")).POST(
        json({ amountCents: 7000, method: "CHECK", reference: `check ${n}`, paymentDate: "2026-03-05", confirmOverpayment }), { params: Promise.resolve({ householdId: who.householdId, chargeId }) }
      ),
    import: async (who, duesChargeId, confirmOverpayment) => {
      const batch = await prisma.paymentImportBatch.create({ data: { organizationId, sourceType: "ZELLE" } });
      const item = (await prisma.paymentImportItem.findFirst({ where: { matchedMemberId: who.memberId } })) ??
        (await prisma.paymentImportItem.create({ data: { organizationId, batchId: batch.id, sourceType: "ZELLE", externalTransactionId: `z-${stamp}-${n}`, transactionDate: new Date("2026-03-05T12:00:00Z"), amount: 70, matchedMemberId: who.memberId, verificationStatus: "VERIFIED" } }));
      return (await import("@/app/api/payments/imports/[id]/post/route")).POST(json({ itemId: item.id, postedAs: "DUES_PAYMENT", duesChargeId, confirmOverpayment }));
    },
    "approved report": async (who, duesChargeId, confirmOverpayment) => {
      const report = (await prisma.paymentReport.findFirst({ where: { memberId: who.memberId } })) ??
        (await prisma.paymentReport.create({ data: { organizationId, memberId: who.memberId, amount: 70, paymentMethod: "CASH", paymentDate: new Date("2026-03-05T12:00:00Z"), duesChargeId } }));
      return (await import("@/app/api/admin/payment-reports/[id]/approve/route")).POST(json({ confirmOverpayment }), { params: Promise.resolve({ id: report.id }) });
    },
  };

  it.each(Object.keys(ways))("%s: warns before an overpayment, then covers the oldest open charge and keeps the rest", async (way) => {
    const who = await family();
    const [oldest, chosen, newest] = [await who.charge(15, 0), await who.charge(20, 2), await who.charge(25, 4)];
    const refused = await read(await ways[way](who, chosen.id));
    expect(refused).toMatchObject({ status: 409, body: { code: "OVERPAYMENT", error: expect.stringContaining("$50.00 more than the $20.00") } });
    expect(await prisma.duesPayment.count({ where: { memberId: who.memberId } })).toBe(0);

    expect((await ways[way](who, chosen.id, true)).status).toBeLessThan(300);
    expect([await paid(oldest.id), await paid(chosen.id), await paid(newest.id)]).toEqual([15, 20, 25]);
    const { duesCreditCents } = await import("@/lib/dues-ledger");
    expect(await duesCreditCents({ organizationId, memberId: who.memberId })).toBe(1000);
    expect(await prisma.duesPayment.count({ where: { memberId: who.memberId } })).toBe(1);
  });

  it("a receipt for dues is sent only when a mail left, and shows a later refund", async () => {
    const who = await family("kim@example.test");
    const due = await who.charge(70, 1);
    const recorded = await read(await (await import("@/app/api/dues/payments/route")).POST(json({ memberId: who.memberId, duesChargeId: due.id, amount: 70, method: "CASH", paymentDate: "2026-01-01T00:00:00.000Z", receipt: true })));
    const receipt = () => prisma.duesReceipt.findFirst({ where: { memberId: who.memberId } });
    expect(await receipt()).toMatchObject({ deliveryStatus: "NOT_SENT", deliveredAt: null, receiptNumber: recorded.body.receipt.receiptNumber });
    const id = recorded.body.data.id;
    const send = async () => read(await (await import("@/app/api/dues/payments/[id]/receipt/route")).POST(json({ send: true }), { params: Promise.resolve({ id }) }));
    state.mail = "fails";
    expect((await send()).body.data.sent).toBe(false);
    expect(await receipt()).toMatchObject({ deliveryStatus: "FAILED", deliveredAt: null });
    await prisma.duesPayment.update({ where: { id }, data: { returnedAmount: 20 } });
    state.mail = "sent";
    expect((await send()).body.data.sent).toBe(true);
    expect((await receipt()).deliveryStatus).toBe("SENT");
    expect(state.mails.at(-1)).toMatchObject({ to: "kim@example.test", date: "January 1, 2026", amount: "$70.00 ($20.00 refunded or reversed)", memberName: expect.stringContaining("Made-up household") });
    expect(await prisma.duesReceipt.count({ where: { memberId: who.memberId } })).toBe(1);
  });

  it("the household form takes only the methods the organization accepts", async () => {
    const who = await family();
    const due = await who.charge(70, 1);
    await prisma.paymentMethodConfig.updateMany({ where: { organizationId, method: "CHECK" }, data: { isActive: false } });
    const refused = await read(await ways["household form"](who, due.id));
    await prisma.paymentMethodConfig.updateMany({ where: { organizationId, method: "CHECK" }, data: { isActive: true } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("doesn't accept this payment method");
    expect(await paid(due.id)).toBe(0);
  });

  it("the same cash contribution twice in a row is refused, also at the same moment", async () => {
    const who = await family();
    const { POST } = await import("@/app/api/contributions/route");
    const gift = { memberId: who.memberId, amount: 40, contributionDate: "2026-03-05T12:00:00.000Z", paymentMethod: "CASH", source: "MANUAL" };
    const both = await Promise.all([POST(json(gift)), POST(json(gift))]);
    expect(both.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await read(await POST(json(gift)))).body.error).toContain("already recorded a few minutes ago");
    expect((await POST(json({ ...gift, notes: "Second envelope" }))).status).toBe(201);
    expect(await prisma.contribution.count({ where: { memberId: who.memberId } })).toBe(2);
  });

  describe.each(["UTC", "America/New_York", "Asia/Tokyo"])("dues periods on a server clock in %s", (zone) => {
    const original = process.env.TZ;
    beforeAll(() => { process.env.TZ = zone; });
    afterAll(() => { process.env.TZ = original; });

    it("are the same days, and are never charged twice after the server moved", async () => {
      n += 1;
      const member = await prisma.orgMember.create({ data: { organizationId, firstName: "Lee", lastName: `Made-up ${n}`, joinDate: new Date("2026-01-01T00:00:00Z"), duesAccounts: { create: { organizationId, name: "Monthly", amountDefault: 10, frequency: "monthly" } } } });
      const { generateMissingDuesChargesForMember } = await import("@/lib/dues-accrual");
      // 8:30 pm on 31 March in New York: April hasn't begun for the organization.
      const made = await generateMissingDuesChargesForMember(member.id, new Date("2026-04-01T00:30:00Z"));
      expect(made.generated.map((row) => [row.periodStart!.toISOString(), row.dueDate.toISOString()])).toEqual([
        ["2026-01-01T00:00:00.000Z", "2026-01-31T23:59:59.999Z"],
        ["2026-02-01T00:00:00.000Z", "2026-02-28T23:59:59.999Z"],
        ["2026-03-01T00:00:00.000Z", "2026-03-31T23:59:59.999Z"],
      ]);
      // As a server on New York's clock stored it: that zone's midnights.
      await prisma.duesCharge.update({ where: { id: made.generated[1].id }, data: { periodStart: new Date("2026-02-01T05:00:00Z"), periodEnd: new Date("2026-03-01T04:59:59.999Z") } });
      expect((await generateMissingDuesChargesForMember(member.id, new Date("2026-04-01T00:30:00Z"))).generated).toEqual([]);
    });

    it("are overdue from the day after the due day in New Jersey", async () => {
      const who = await family();
      await prisma.duesCharge.create({ data: { organizationId, memberId: who.memberId, duesAccountId: who.accountId, amountDue: 5, dueDate: new Date("2026-03-31T12:00:00Z") } });
      const { evaluateMemberDelinquency } = await import("@/lib/member-delinquency");
      const late = async (now: string) => {
        await evaluateMemberDelinquency(who.memberId, { asOfDate: new Date(now) });
        return (await prisma.orgMember.findUnique({ where: { id: who.memberId } })).isDelinquent;
      };
      expect(await late("2026-04-01T03:30:00Z")).toBe(false); // 11:30 pm on 31 March
      expect(await late("2026-04-01T04:30:00Z")).toBe(true); // 12:30 am on 1 April
    });
  });

  describe("card payments of dues", () => {
    async function link(linkType: "DUES" | "GENERAL") {
      const card = await prisma.paymentMethodConfig.findFirst({ where: { organizationId, method: "STRIPE" } }) ?? await prisma.paymentMethodConfig.create({ data: { organizationId, method: "STRIPE", label: "Card" } });
      return prisma.paymentLink.create({ data: { organizationId, slug: `paths-${stamp}-${(n += 1)}`, title: "Pay", linkType, amount: 25, methods: { create: [{ paymentMethodConfigId: card.id }] } } });
    }
    const vertical = (primaryVertical: string) => prisma.organization.update({ where: { id: organizationId }, data: { primaryVertical } });
    const publicCheckout = async (slug: string) => read(await (await import("@/app/api/pay/[slug]/checkout/route")).POST(json({}), { params: Promise.resolve({ slug }) }));
    const memberCheckout = async () => read(await (await import("@/app/api/member-portal/dues/checkout/route")).POST(json({ organizationId, amount: 25 })));

    it("can't be started for a PTA, on any way in", async () => {
      const dues = await link("DUES");
      const before = state.sessions;
      const who = await family();
      state.session = { ...state.session, memberId: who.memberId };
      for (const answer of [await publicCheckout(dues.slug), await memberCheckout()]) {
        expect(answer.status).toBe(409);
        expect(answer.body.error).toContain("pay by cash or check");
      }
      expect(state.sessions).toBe(before);
      expect(await prisma.pendingPayment.count({ where: { organizationId } })).toBe(0);
      const { findActivePaymentLink } = await import("@/lib/payment-links");
      expect(await findActivePaymentLink({ organizationId, linkType: "DUES" })).toBeNull();
      const { getPtaParentDuesSummary } = await import("@/lib/labs/pta/parent-dues");
      expect(await getPtaParentDuesSummary(organizationId, who.householdId)).toMatchObject({ onlinePaymentLinkSlug: null, cardDuesNotice: expect.stringContaining("cash or check") });

      const create = async (body: object) => (await import("@/app/api/payment-links/route")).POST(json({ title: "Dues", amount: 25, ...body }));
      const [card, cash] = [await prisma.paymentMethodConfig.findFirst({ where: { organizationId, method: "STRIPE" } }), await prisma.paymentMethodConfig.findFirst({ where: { organizationId, method: "CASH" } })];
      expect((await create({ linkType: "DUES", paymentMethodConfigIds: [card.id] })).status).toBe(409);
      expect((await create({ linkType: "DUES", paymentMethodConfigIds: [cash.id] })).status).toBe(201);
      const { PATCH } = await import("@/app/api/payment-links/[id]/route");
      const patch = (id: string, body: object) => PATCH(new Request("http://localhost/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
      expect((await patch((await link("GENERAL")).id, { linkType: "DUES" })).status).toBe(409);
      expect((await patch(dues.id, { status: "inactive" })).status).toBe(200);
      // Other payments of a PTA are not touched.
      expect((await publicCheckout((await link("GENERAL")).slug)).status).toBe(200);
    });

    it("stay possible for other organizations until CARD_DUES_ENABLED says no", async () => {
      await vertical("COMMUNITY");
      const dues = await link("DUES");
      expect((await publicCheckout(dues.slug)).status).toBe(200);
      expect((await memberCheckout()).status).toBe(200);
      state.cardDues = "false";
      expect((await publicCheckout(dues.slug)).status).toBe(409);
      expect((await memberCheckout()).status).toBe(409);
      await vertical("PTA");
    });
  });
});
