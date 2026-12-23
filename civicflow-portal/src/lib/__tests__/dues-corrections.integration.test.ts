import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Reversals, refunds, overpayments and credit of dues, against a real
 * database. All people are made up; no money moves.
 *
 * Skipped by default. Run with DATABASE_URL (a local test database) and
 * HOA_RUN_DB_INTEGRATION_TEST=1.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

describe.skipIf(!RUN)("dues corrections, overpayment and credit", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let organizationId = "";
  const users: string[] = [];
  const stamp = `${Date.now()}`;
  let n = 0;

  async function person(role: string) {
    n += 1;
    const user = await prisma.user.create({ data: { email: `dc-${stamp}-${n}@example.test`, passwordHash: "x" } });
    users.push(user.id);
    await prisma.organizationMembership.create({ data: { userId: user.id, organizationId, role, status: "active" } });
    return { userId: user.id as string, role };
  }
  const signIn = (who: { userId: string; role: string }) => {
    state.session = { userId: who.userId, userEmail: "officer@example.test", organizationId, role: who.role };
  };
  async function member(userId?: string) {
    n += 1;
    const row = await prisma.orgMember.create({ data: { organizationId, firstName: "Robin", lastName: `Fictional ${n}`, ...(userId ? { userId } : {}) } });
    const account = await prisma.duesAccount.create({ data: { organizationId, memberId: row.id, name: "Annual dues", frequency: "annual" } });
    return { memberId: row.id as string, accountId: account.id as string };
  }
  async function charge(who: { memberId: string; accountId: string }, amountDue: number, month: number) {
    n += 1;
    return prisma.duesCharge.create({
      data: {
        organizationId, memberId: who.memberId, duesAccountId: who.accountId, amountDue, dueDate: new Date(Date.UTC(2026, month, 1)),
        periodStart: new Date(Date.UTC(2020, 0, 1) + n * 86_400_000), periodEnd: new Date(Date.UTC(2021, 0, 1) + n * 86_400_000),
      },
    });
  }
  const json = (body: unknown) => new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  async function pay(body: Record<string, unknown>) {
    const { POST } = await import("@/app/api/dues/payments/route");
    const response = await POST(json({ paymentDate: "2026-03-05T12:00:00.000Z", method: "CASH", ...body }));
    return { status: response.status, body: await response.json() };
  }
  async function correct(paymentId: string, body: Record<string, unknown>) {
    const requestKey = `key-${stamp}-${(n += 1)}`;
    const { POST } = await import("@/app/api/dues/payments/[id]/corrections/route");
    const response = await POST(json({ requestKey, reason: "Entered wrongly", returnedSoFar: 0, kind: "REVERSAL", ...body }), { params: Promise.resolve({ id: paymentId }) });
    return { status: response.status, body: await response.json() };
  }
  async function spendCredit(memberId: string, duesChargeId?: string) {
    const { POST } = await import("@/app/api/dues/members/[memberId]/credit/route");
    const response = await POST(json({ duesChargeId }), { params: Promise.resolve({ memberId }) });
    return { status: response.status, body: await response.json() };
  }
  const chargeNow = async (id: string) => {
    const row = await prisma.duesCharge.findUnique({ where: { id } });
    return [row.status, Number(row.amountPaid)];
  };
  const paymentNow = (id: string) => prisma.duesPayment.findUnique({ where: { id }, include: { corrections: true, allocations: true } });
  const creditOf = async (memberId: string) => (await import("@/lib/dues-ledger")).duesCreditCents({ organizationId, memberId });
  /** The balance check must agree with whatever a test left behind. */
  async function agrees(memberId: string) {
    const { checkDuesBalances } = await import("@/lib/dues-balance-check");
    const row = (await checkDuesBalances(organizationId)).rows.find((item) => item.memberId === memberId)!;
    expect(row.differences).toEqual([]);
    expect(row.creditCents).toBe(await creditOf(memberId));
    return row;
  }

  let finance: { userId: string; role: string };
  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    organizationId = (await prisma.organization.create({ data: { slug: `dues-corr-${stamp}`, name: "Dues Corrections", billingExempt: true } })).id;
    await prisma.orgSettings.create({ data: { organizationId, timezone: "America/New_York" } });
    finance = await person("FINANCE");
    signIn(finance);
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it("reverses a payment: the original stays, the charge is owed again, and it is audited", async () => {
    const who = await member();
    const due = await charge(who, 50, 0);
    const paid = await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 50, reference: "101", method: "CHECK" });
    expect(paid.status).toBe(201);
    expect(await chargeNow(due.id)).toEqual(["PAID", 50]);
    const before = await paymentNow(paid.body.data.id);

    const done = await correct(before.id, { amount: 50, reason: "Check 101 bounced" });
    expect(done.status).toBe(201);
    expect(await chargeNow(due.id)).toEqual(["PENDING", 0]);
    const after = await paymentNow(before.id);
    for (const field of ["amount", "paymentDate", "method", "reference", "duesChargeId", "voidedAt", "createdAt"]) expect(after[field]).toEqual(before[field]);
    expect(Number(after.returnedAmount)).toBe(50);
    expect(after.corrections[0]).toMatchObject({ kind: "REVERSAL", reason: "Check 101 bounced", createdByUserId: finance.userId });
    const audit = await prisma.auditEvent.findFirst({ where: { organizationId, action: "dues_payment.reversal", resourceId: before.id } });
    expect(audit?.actorId).toBe(finance.userId);
    // The same check can be entered again after its reversal.
    expect((await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 50, reference: "101", method: "CHECK" })).status).toBe(201);
    expect(await agrees(who.memberId)).toMatchObject({ receivedCents: 10000, returnedCents: 5000, owedCents: 0 });
  });

  it("refunds in parts, never more than what is left, in whole cents", async () => {
    const who = await member();
    const due = await charge(who, 30, 0);
    const { id } = (await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 30 })).body.data;
    const refund = { kind: "REFUND", method: "CASH", reason: "Family moved away" };
    expect((await correct(id, { ...refund, amount: 10.1 })).status).toBe(201);
    expect(await chargeNow(due.id)).toEqual(["PARTIAL", 19.9]);
    expect((await correct(id, { ...refund, amount: 20, returnedSoFar: 10.1 })).status).toBe(409);
    // A second officer's form that was opened before the first refund.
    const stale = await correct(id, { ...refund, amount: 5 });
    expect(stale).toMatchObject({ status: 409, body: { error: expect.stringContaining("a moment ago") } });
    expect((await correct(id, { ...refund, amount: 0.001, returnedSoFar: 10.1 })).status).toBe(400);
    expect((await correct(id, { ...refund, amount: 5, returnedSoFar: 10.1, reason: "" })).status).toBe(400);
    expect((await correct(id, { ...refund, amount: 5, returnedSoFar: 10.1, method: undefined })).status).toBe(400);
    expect((await correct(id, { ...refund, amount: 19.9, returnedSoFar: 10.1 })).status).toBe(201);
    expect((await correct(id, { ...refund, amount: 0.01, returnedSoFar: 30 })).status).toBe(409);
    expect(await chargeNow(due.id)).toEqual(["PENDING", 0]);
    await agrees(who.memberId);
  });

  it("records one correction for a double click, and one of two at the same time", async () => {
    const who = await member();
    const due = await charge(who, 40, 0);
    const { id } = (await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 40 })).body.data;
    const same = { amount: 10, requestKey: `double-${stamp}` };
    const twice = await Promise.all([correct(id, same), correct(id, same)]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 201]);
    const two = await Promise.all([correct(id, { amount: 30, returnedSoFar: 10 }), correct(id, { amount: 30, returnedSoFar: 10 })]);
    expect(two.map((r) => r.status).sort()).toEqual([201, 409]);
    const after = await paymentNow(id);
    expect([after.corrections.length, Number(after.returnedAmount)]).toEqual([2, 40]);
    await agrees(who.memberId);
  });

  it("the database itself refuses to return more than was paid", async () => {
    const who = await member();
    const { id } = (await pay({ memberId: who.memberId, amount: 5 })).body.data;
    await expect(prisma.duesPayment.update({ where: { id }, data: { returnedAmount: 5.01 } })).rejects.toThrow();
  });

  it("puts a typing mistake right in one step", async () => {
    const who = await member();
    const due = await charge(who, 25, 0);
    const { id } = (await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 52, confirmOverpayment: true, method: "CHECK", reference: "7" })).body.data;
    const done = await correct(id, { amount: 52, replacement: { amount: 25, paymentDate: "2026-03-05", method: "CHECK", reference: "7" } });
    expect(done.status).toBe(201);
    const replacement = await paymentNow(done.body.data.replacementPaymentId);
    expect([Number(replacement.amount), replacement.correctionOfId, replacement.duesChargeId]).toEqual([25, id, due.id]);
    expect(await chargeNow(due.id)).toEqual(["PAID", 25]);
    expect(await creditOf(who.memberId)).toBe(0);
    await agrees(who.memberId);
  });

  it("leaves everything alone when the replacement can't be recorded", async () => {
    const who = await member();
    const due = await charge(who, 25, 0);
    const { id } = (await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 20 })).body.data;
    const refused = await correct(id, { amount: 20, replacement: { amount: 40, paymentDate: "2026-03-05", method: "CASH" } });
    expect([refused.status, refused.body.code]).toEqual([409, "OVERPAYMENT"]);
    const after = await paymentNow(id);
    expect([after.corrections.length, Number(after.returnedAmount)]).toEqual([0, 0]);
    expect(await chargeNow(due.id)).toEqual(["PARTIAL", 20]);
  });

  it("refuses the person's own payment, their household's, and people without the right", async () => {
    const own = await member(finance.userId);
    const mine = (await pay({ memberId: own.memberId, amount: 5 })).body.data.id;
    expect((await correct(mine, { amount: 5 })).status).toBe(403);

    const billing = await member();
    const household = await prisma.ptaHousehold.create({ data: { organizationId, displayName: "Fictional household", schoolYear: "2025-2026", orgMemberId: billing.memberId } });
    await prisma.ptaHouseholdAdult.create({ data: { organizationId, householdId: household.id, name: "Robin Fictional", userId: finance.userId } });
    const family = (await pay({ memberId: billing.memberId, amount: 5 })).body.data.id;
    expect((await correct(family, { amount: 5 })).status).toBe(403);

    const other = await member();
    const theirs = (await pay({ memberId: other.memberId, amount: 5 })).body.data.id;
    for (const role of ["MEMBER", "READ_ONLY"]) {
      signIn(await person(role));
      expect((await correct(theirs, { amount: 5 })).status, role).toBe(403);
    }
    // Also for a role that may record dues but not void financial records.
    const { correctionRefusal } = await import("@/lib/dues-corrections");
    expect(await correctionRefusal(organizationId, other.memberId, { userId: finance.userId, role: "STAFF" as never })).toContain("Only an owner");
    expect(await correctionRefusal(organizationId, other.memberId, { userId: finance.userId, role: "FINANCE" as never })).toBeNull();
    signIn(finance);
    expect(Number((await paymentNow(theirs)).returnedAmount)).toBe(0);
  });

  it("warns before an overpayment, then covers other charges oldest first and keeps the rest as credit", async () => {
    const who = await member();
    const [chosen, older, newer] = [await charge(who, 20, 5), await charge(who, 15, 0), await charge(who, 10, 8)];
    const warned = await pay({ memberId: who.memberId, duesChargeId: chosen.id, amount: 50 });
    expect([warned.status, warned.body.code]).toEqual([409, "OVERPAYMENT"]);
    expect(warned.body.error).toContain("$30.00 more than the $20.00");
    expect(warned.body.error).toContain("$5.00 will stay on the account as credit");
    expect(await prisma.duesPayment.count({ where: { memberId: who.memberId } })).toBe(0);

    expect((await pay({ memberId: who.memberId, duesChargeId: chosen.id, amount: 50, confirmOverpayment: true })).status).toBe(201);
    expect(await Promise.all([chosen, older, newer].map((row) => chargeNow(row.id)))).toEqual([["PAID", 20], ["PAID", 15], ["PAID", 10]]);
    expect(await creditOf(who.memberId)).toBe(500);

    // Credit is used only when an officer says so, and only once.
    const later = await charge(who, 8, 9);
    expect(await chargeNow(later.id)).toEqual(["PENDING", 0]);
    const both = await Promise.all([spendCredit(who.memberId, later.id), spendCredit(who.memberId, later.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await chargeNow(later.id)).toEqual(["PARTIAL", 5]);
    expect(await creditOf(who.memberId)).toBe(0);
    expect(await prisma.auditEvent.count({ where: { organizationId, action: "dues_credit.applied", resourceId: who.memberId } })).toBe(1);
    expect(await agrees(who.memberId)).toMatchObject({ owedCents: 300 });

    // A refund of the whole payment takes it off every charge it had covered.
    const payment = await prisma.duesPayment.findFirst({ where: { memberId: who.memberId } });
    expect((await correct(payment.id, { kind: "REFUND", method: "CHECK", amount: 50 })).status).toBe(201);
    expect(await agrees(who.memberId)).toMatchObject({ owedCents: 5300, creditCents: 0 });
  });

  it("a payment without a charge stays as credit and can be used later", async () => {
    const who = await member();
    await pay({ memberId: who.memberId, amount: 12 });
    expect(await creditOf(who.memberId)).toBe(1200);
    const due = await charge(who, 10, 1);
    expect((await spendCredit(who.memberId)).body.data.appliedCents).toBe(1000);
    expect(await chargeNow(due.id)).toEqual(["PAID", 10]);
    expect(await creditOf(who.memberId)).toBe(200);
    await agrees(who.memberId);
  });

  it("handles payments recorded before this change, overpaid ones too", async () => {
    const who = await member();
    const due = await charge(who, 20, 0);
    await prisma.duesCharge.update({ where: { id: due.id }, data: { amountPaid: 35, status: "PAID" } });
    const old = async (amount: number) =>
      prisma.duesPayment.create({ data: { organizationId, memberId: who.memberId, duesChargeId: due.id, amount, method: "CASH", paymentDate: new Date("2025-02-01T00:00:00Z") } });
    const [first, second] = [await old(20), await old(15)];
    expect(await agrees(who.memberId)).toMatchObject({ creditCents: 1500, owedCents: 0 });

    const next = await charge(who, 9, 3);
    expect((await spendCredit(who.memberId)).body.data.appliedCents).toBe(900);
    expect(await chargeNow(next.id)).toEqual(["PAID", 9]);
    expect(await agrees(who.memberId)).toMatchObject({ creditCents: 600, owedCents: 0 });

    expect((await correct(first.id, { amount: 20 })).status).toBe(201);
    expect((await agrees(who.memberId)).receivedCents - 2000).toBe(1500);
    expect((await correct(second.id, { amount: 15 })).status).toBe(201);
    expect(await agrees(who.memberId)).toMatchObject({ creditCents: 0, owedCents: 2900 });
  });

  it("the balance check finds a figure that was changed by hand, and repairs nothing", async () => {
    const who = await member();
    const due = await charge(who, 20, 0);
    await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 5 });
    await prisma.duesCharge.update({ where: { id: due.id }, data: { amountPaid: 9 } });
    const { checkDuesBalances } = await import("@/lib/dues-balance-check");
    const found = (await checkDuesBalances(organizationId)).withDifferences;
    expect(found.map((row) => [row.memberId, row.differences.map((d) => [d.stored, d.computed])])).toEqual([[who.memberId, [["$9.00", "$5.00"]]]]);
    expect(await chargeNow(due.id)).toEqual(["PARTIAL", 9]);
    await prisma.duesCharge.update({ where: { id: due.id }, data: { amountPaid: 5 } });
  });

  it("Stripe refunds and disputes count once each, and are withdrawn when they don't stand", async () => {
    const who = await member();
    const due = await charge(who, 60, 0);
    const { recordDuesPayment } = await import("@/lib/dues-payments");
    const payment = await recordDuesPayment({
      organizationId, memberId: who.memberId, duesChargeId: due.id, amount: 60, paymentDate: new Date("2026-02-01T12:00:00Z"), method: "STRIPE",
      reference: `cs_${stamp}`, providerPaymentIntentId: `pi_${stamp}`, charge: due, overpaymentConfirmed: true,
    });
    const { applyProviderDuesRefund, applyProviderDuesDispute } = await import("@/lib/dues-corrections");
    const at = new Date("2027-01-01T01:30:00Z"); // 8:30 pm on 31 December in New York
    const refund = { id: `re_${stamp}`, amountCents: 2000, status: "succeeded", at };
    expect(await applyProviderDuesRefund(payment.id, { ...refund, status: "pending" })).toBe("NOT_DECIDED");
    const outcomes = await Promise.all([applyProviderDuesRefund(payment.id, refund), applyProviderDuesRefund(payment.id, refund)]);
    expect(outcomes.sort()).toEqual(["APPLIED", "DUPLICATE"]);
    expect(await chargeNow(due.id)).toEqual(["PARTIAL", 40]);
    expect((await paymentNow(payment.id)).corrections[0].effectiveDate.toISOString()).toBe("2026-12-31T12:00:00.000Z");
    expect(await applyProviderDuesRefund(payment.id, { ...refund, status: "failed", failureReason: "lost_or_stolen_card" })).toBe("WITHDRAWN");
    expect(await chargeNow(due.id)).toEqual(["PAID", 60]);

    // Exactly 7 pm in winter is 00:00 UTC of the next day: still a moment, not a typed day.
    expect(await applyProviderDuesRefund(payment.id, { id: `re2_${stamp}`, amountCents: 100, status: "succeeded", at: new Date("2027-01-01T00:00:00Z") })).toBe("APPLIED");
    expect((await prisma.duesPaymentCorrection.findUnique({ where: { providerObjectId: `re2_${stamp}` } })).effectiveDate.toISOString()).toBe("2026-12-31T12:00:00.000Z");

    const dispute = { id: `du_${stamp}`, amountCents: 6300, status: "needs_response", at };
    await applyProviderDuesDispute(payment.id, dispute);
    expect(await chargeNow(due.id)).toEqual(["PARTIAL", 59]);
    expect(await applyProviderDuesDispute(payment.id, { ...dispute, status: "lost" })).toBe("APPLIED");
    expect(await applyProviderDuesDispute(payment.id, dispute)).toBe("DUPLICATE");
    expect(await chargeNow(due.id)).toEqual(["PENDING", 0]);
    expect((await correct(payment.id, { amount: 1, returnedSoFar: 60 })).status).toBe(409);
    await agrees(who.memberId);
  });

  it("a waiver forgives only what is still owed", async () => {
    const who = await member();
    const due = await charge(who, 20, 0);
    await pay({ memberId: who.memberId, duesChargeId: due.id, amount: 5 });
    const household = await prisma.ptaHousehold.create({ data: { organizationId, displayName: "Waived household", schoolYear: "2025-2026", orgMemberId: who.memberId } });
    const { waivePtaDuesCharge } = await import("@/lib/labs/pta/dues");
    await waivePtaDuesCharge(organizationId, household.id, due.id, "Hardship", finance.userId);
    expect(Number((await prisma.duesAdjustment.findFirst({ where: { duesChargeId: due.id } })).amount)).toBe(15);
    expect(await agrees(who.memberId)).toMatchObject({ owedCents: 0, creditCents: 0 });
  });
});
