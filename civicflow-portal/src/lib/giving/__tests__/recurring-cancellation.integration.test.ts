import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stopping a recurring gift: real database, real routes, real permission
 * rules. Stripe is SIMULATED here (a small in-memory copy whose behaviour was
 * checked against the Stripe sandbox); sign-in and mail are stand-ins. All
 * people and organizations are made up.
 *
 * Skipped by default. Run with:
 *   DATABASE_URL="postgresql://postgres@localhost:5546/<local test db>" \
 *   HOA_RUN_DB_INTEGRATION_TEST=1 npx vitest run src/lib/giving/__tests__/recurring-cancellation.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({
  session: null as null | Record<string, unknown>,
  mobileUser: null as null | string,
  mails: [] as { to: string; text: string }[],
  subs: new Map<string, string>(),
  invoices: [] as { id: string; subscription: string; status: string; auto_advance: boolean; payment_intent: { status: string } | null }[],
  cancels: 0,
  duringList: null as null | (() => Promise<unknown>),
  customers: [] as { customer: string; id: string; metadata: { scheduleId: string } }[],
  fault: "" as "" | "down" | "cancel_down" | "answer_lost" | "disconnected" | "invoices_down",
}));
const stripe = vi.hoisted(() => {
  const error = (code: string, statusCode: number) => Object.assign(new Error(code), { code, statusCode });
  const check = (id: string) => {
    if (state.fault === "disconnected") throw error("account_invalid", 403);
    if (state.fault === "down") throw error("api_connection_error", 0);
    if (!state.subs.has(id)) throw error("resource_missing", 404);
  };
  return {
    subscriptions: {
      cancel: async (id: string) => {
        state.cancels += 1;
        check(id);
        if (state.fault === "cancel_down") throw error("api_connection_error", 0);
        if (["canceled", "incomplete_expired"].includes(state.subs.get(id)!)) throw error("resource_missing", 404); // as Stripe does
        state.subs.set(id, "canceled");
        if (state.fault === "answer_lost") throw error("api_connection_error", 0);
        return { id, status: "canceled" };
      },
      retrieve: async (id: string) => (check(id), { id, status: state.subs.get(id) }),
      list: async ({ customer }: { customer: string }) => {
        if (state.fault === "down") throw error("api_connection_error", 0);
        if (customer.startsWith("cus_gone")) throw Object.assign(new Error("simulated"), { code: "account_invalid" });
        await state.duringList?.();
        return { data: state.customers.filter((c) => c.customer === customer) };
      },
    },
    checkout: { sessions: { list: async () => ({ data: [] }) } },
    invoices: {
      list: async (q: { subscription: string; status: string }) => {
        if (state.fault === "invoices_down") throw error("api_connection_error", 0);
        return { data: state.invoices.filter((i) => i.subscription === q.subscription && i.status === q.status) };
      },
      voidInvoice: async (id: string) => Object.assign(state.invoices.find((i) => i.id === id)!, { status: "void", auto_advance: false }),
      update: async (id: string, change: object) => Object.assign(state.invoices.find((i) => i.id === id)!, change),
      retrieve: async (id: string) => state.invoices.find((i) => i.id === id),
    },
  };
});
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/stripe", () => ({ getStripe: () => stripe }));
vi.mock("@/lib/payments/stripe-connect", async (original) => ({ ...(await original<object>()), getStripeForMode: async () => stripe }));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<object>()),
  sendEmail: async (m: { to: string; text: string }) => (state.mails.push({ to: m.to, text: m.text }), { sent: true }),
}));
vi.mock("@/lib/mobile-auth", async (original) => {
  const real = await original<typeof import("@/lib/mobile-auth")>();
  return {
    ...real,
    requireMobileAuth: async () => {
      if (!state.mobileUser) throw new real.MobileAuthError();
      return { userId: state.mobileUser, email: "" };
    },
  };
});

describe.skipIf(!RUN)("stopping a recurring gift", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const stamp = `${Date.now()}`;
  let n = 0;
  let orgA = "";
  let orgB = "";
  let donor = "";
  let other = "";
  let admin = "";
  const funds: Record<string, string> = {};

  const user = async (name: string) => (await prisma.user.create({ data: { email: `${name}-${stamp}@example.test`, passwordHash: "x" } })).id as string;
  async function gift(extra: Record<string, unknown> = {}) {
    const organizationId = (extra.organizationId as string) ?? orgA;
    const sub = `sub_sim_${stamp}_${++n}`;
    state.subs.set(sub, "active");
    return prisma.recurringContributionSchedule.create({
      data: {
        organizationId, contributorUserId: donor, fundId: funds[organizationId], amount: 25, frequency: "MONTHLY", status: "ACTIVE",
        providerSubscriptionId: sub, stripeConnectedAccountId: "acct_simulated", nextContributionDate: new Date("2027-01-01"), ...extra,
      },
    });
  }
  const read = (id: string) => prisma.recurringContributionSchedule.findUnique({ where: { id } });
  const audits = (id: string, action: string) => prisma.auditEvent.count({ where: { resourceId: id, action } });
  const json = (url: string, method: string, body: unknown) => new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  async function web(id: string, userId = donor, organizationId = orgA) {
    state.session = { userId };
    const { PATCH } = await import("@/app/api/giving/my-recurring/[scheduleId]/route");
    return PATCH(json("http://localhost/x", "PATCH", { organizationId, action: "cancel" }), { params: Promise.resolve({ scheduleId: id }) });
  }
  async function app(id: string, userId: string | null = donor, organizationId = orgA) {
    state.mobileUser = userId;
    const { POST } = await import("@/app/api/mobile/giving/recurring/manage/route");
    return POST(json("http://localhost/x", "POST", { organizationId, scheduleId: id, action: "cancel" }));
  }
  async function staff(id: string, role = "ORG_ADMIN", organizationId = orgA) {
    state.session = { userId: admin, userEmail: "admin@example.test", organizationId, role };
    const { POST } = await import("@/app/api/giving/recurring/[scheduleId]/cancel/route");
    return POST(new Request("http://localhost/x", { method: "POST" }), { params: Promise.resolve({ scheduleId: id }) });
  }

  beforeAll(async () => {
    const { PrismaClient } = await import("@prisma/client");
    prisma = new PrismaClient();
    for (const label of ["a", "b"]) {
      // No plan, no trial, giving never switched on: the hardest case for a donor.
      const org = await prisma.organization.create({ data: { slug: `gift-stop-${label}-${stamp}`, name: `Gift Stop ${label}`, primaryVertical: "COMMUNITY" } });
      funds[org.id] = (await prisma.fund.create({ data: { organizationId: org.id, name: "General" } })).id;
      if (label === "a") orgA = org.id;
      else orgB = org.id;
    }
    donor = await user("donor");
    other = await user("other");
    admin = await user("admin");
    await prisma.organizationMembership.create({ data: { userId: other, organizationId: orgA, role: "MEMBER", status: "active" } });
  });
  beforeEach(() => Object.assign(state, { fault: "", mails: [], invoices: [], customers: [], cancels: 0, session: null, mobileUser: null }));
  afterAll(async () => {
    const where = { organizationId: { in: [orgA, orgB] } };
    for (const model of ["contribution", "recurringContributionSchedule", "organizationMemberStripeCustomer", "subscription", "fund", "auditEvent", "organizationMembership", "orgRolePermissionSet", "contributionSequence"]) {
      await prisma?.[model]?.deleteMany({ where }).catch(() => undefined);
    }
    await prisma?.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
    await prisma?.user.deleteMany({ where: { id: { in: [donor, other, admin] } } });
    await prisma?.$disconnect();
  });

  it.each([["website", web], ["mobile app", app]] as const)("donor, on the %s: works without a plan or a membership", async (_where, cancel) => {
    const row = await gift();
    const past = await prisma.contribution.create({ data: { organizationId: orgA, recurringScheduleId: row.id, contributorUserId: donor, amount: 25, contributionDate: new Date(), paymentMethod: "STRIPE" } });
    const response = await cancel(row.id);
    expect(response.status).toBe(200);
    expect(state.subs.get(row.providerSubscriptionId)).toBe("canceled");
    expect(await read(row.id)).toMatchObject({ status: "CANCELLED", nextContributionDate: null });
    expect(state.mails).toHaveLength(1);
    expect(state.mails[0].text).toContain("membership and dues are not affected");
    expect(await audits(row.id, "giving.recurring_cancelled")).toBe(1);
    expect(await prisma.contribution.findUnique({ where: { id: past.id } })).toEqual(past); // history untouched
  });

  it("nobody else can stop it: another member, another organization, someone signed out", async () => {
    const row = await gift();
    expect((await web(row.id, other)).status).toBe(404);
    expect((await app(row.id, other)).status).toBe(404);
    expect((await web(row.id, donor, orgB)).status).toBe(404);
    expect((await staff(row.id, "ORG_ADMIN", orgB)).status).toBe(404);
    expect((await app(row.id, null)).status).toBe(401);
    state.session = null;
    const { PATCH } = await import("@/app/api/giving/my-recurring/[scheduleId]/route");
    expect((await PATCH(json("http://localhost/x", "PATCH", { organizationId: orgA, action: "cancel" }), { params: Promise.resolve({ scheduleId: row.id }) })).status).toBe(401);
    expect(state.cancels).toBe(0);
    expect((await read(row.id)).status).toBe("ACTIVE");
  });

  it("staff need the right to manage recurring gifts, and can act without a plan", async () => {
    const row = await gift();
    for (const role of ["STAFF", "READ_ONLY", "MEMBER"]) expect((await staff(row.id, role)).status).toBe(403);
    expect(state.cancels).toBe(0);
    expect((await staff(row.id)).status).toBe(200);
    expect(await read(row.id)).toMatchObject({ status: "CANCELLED", cancelReason: "cancelled_by_staff" });
    expect(state.mails[0].text).toContain("is cancelled by Gift Stop a");
  });

  it("other actions still need a plan", async () => {
    const row = await gift();
    await prisma.organizationMembership.create({ data: { userId: donor, organizationId: orgA, role: "MEMBER", status: "active" } });
    const member = await prisma.orgMember.create({ data: { organizationId: orgA, userId: donor, firstName: "Dana", lastName: "Fictional" } });
    state.session = { userId: donor };
    const { PATCH } = await import("@/app/api/giving/my-recurring/[scheduleId]/route");
    const response = await PATCH(json("http://localhost/x", "PATCH", { organizationId: orgA, action: "pause" }), { params: Promise.resolve({ scheduleId: row.id }) });
    expect(response.status).toBe(402);
    await prisma.orgMember.delete({ where: { id: member.id } });
    await prisma.organizationMembership.deleteMany({ where: { userId: donor, organizationId: orgA } });
  });

  it("ten requests at once: one cancellation, one e-mail, one record", async () => {
    const row = await gift();
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? web(row.id) : app(row.id))));
    expect(answers.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(state.mails).toHaveLength(1);
    expect(await audits(row.id, "giving.recurring_cancelled")).toBe(1);
    expect(await audits(row.id, "giving.recurring_cancel_failed")).toBe(0);
  });

  it("Stripe can't be reached: not shown as cancelled, shown as waiting, then works", async () => {
    const row = await gift();
    const { listGiftsOfPerson, listRunningGifts } = await import("@/lib/giving/recurring-cancellation");
    state.fault = "down";
    const response = await web(row.id);
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/NOT cancelled/);
    expect((await read(row.id)).status).toBe("ACTIVE");
    expect(state.mails).toEqual([]);
    expect((await listGiftsOfPerson(donor)).find((g) => g.id === row.id)?.cancellationRequestedAt).not.toBeNull();
    expect((await listRunningGifts(orgA))[0]).toMatchObject({ id: row.id, status: "ACTIVE" });
    expect((await listRunningGifts(orgB))).toEqual([]);

    state.fault = "";
    expect((await web(row.id)).status).toBe(200);
    expect((await listGiftsOfPerson(donor)).find((g) => g.id === row.id)).toMatchObject({ status: "CANCELLED", cancellationRequestedAt: null });
  });

  it("stops unpaid renewals too, and isn't confirmed until that is done", async () => {
    const row = await gift({ status: "PAYMENT_FAILED" });
    const invoice = (id: string, status: string, pi: string | null) => ({ id, subscription: row.providerSubscriptionId, status, auto_advance: true, payment_intent: pi ? { status: pi } : null });
    state.invoices = [invoice("in_retry", "open", "requires_payment_method"), invoice("in_next", "draft", null), invoice("in_bank", "open", "processing"), { ...invoice("in_other", "open", null), subscription: "sub_someone_else" }];
    state.fault = "invoices_down";
    expect((await web(row.id)).status).toBe(503);
    expect((await read(row.id)).status).toBe("PAYMENT_FAILED");
    state.fault = "";
    expect((await web(row.id)).status).toBe(200);
    expect(state.invoices.map((i) => [i.id, i.status, i.auto_advance])).toEqual([
      ["in_retry", "void", false],
      ["in_next", "draft", false],
      ["in_bank", "open", true], // already on its way at the bank
      ["in_other", "open", true],
    ]);
  });

  it("the answer gets lost after Stripe acted: the next look confirms it", async () => {
    const row = await gift();
    state.fault = "answer_lost";
    expect((await web(row.id)).status).toBe(200);
    expect((await read(row.id)).status).toBe("CANCELLED");
  });

  it("the app stops after Stripe acted: asking again finishes it, and so does Stripe's notice", async () => {
    const [first, second] = [await gift(), await gift()];
    state.subs.set(first.providerSubscriptionId, "canceled");
    state.subs.set(second.providerSubscriptionId, "canceled");
    expect((await web(first.id)).status).toBe(200);
    expect(state.mails).toHaveLength(1);
    const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
    await syncScheduleFromSubscription({ providerSubscriptionId: second.providerSubscriptionId, providerStatus: "canceled", cancelAtPeriodEnd: false, deleted: true });
    expect(await read(second.id)).toMatchObject({ status: "CANCELLED", nextContributionDate: null });
  });

  it("a disconnected payment account, or a gift Stripe doesn't know, is never called cancelled", async () => {
    const [disconnected, unknown] = [await gift(), await gift()];
    state.subs.delete(unknown.providerSubscriptionId);
    const missing = await web(unknown.id);
    state.fault = "disconnected";
    for (const [response, row] of [[missing, unknown], [await staff(disconnected.id), disconnected]] as const) {
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatch(/NOT cancelled.*has to stop it there/);
      expect((await read(row.id)).status).toBe("ACTIVE");
    }
  });

  it("late notices don't bring a stopped gift back, and a late payment is still recorded", async () => {
    const row = await gift();
    await web(row.id);
    const giving = await import("@/lib/giving/recurring");
    await giving.markRecurringInvoiceFailed({ providerSubscriptionId: row.providerSubscriptionId, requiresAction: false });
    await giving.syncScheduleFromSubscription({ providerSubscriptionId: row.providerSubscriptionId, providerStatus: "paused", cancelAtPeriodEnd: false, deleted: false });
    const paid = await giving.recordRecurringInvoicePaid({
      providerSubscriptionId: row.providerSubscriptionId, providerInvoiceId: `in_late_${stamp}`, amountPaidCents: 2500, currency: "usd", periodEnd: 1_900_000_000, paymentIntentId: `pi_late_${stamp}`,
    });
    expect(paid.outcome).toBe("RECORDED");
    expect(await read(row.id)).toMatchObject({ status: "CANCELLED", nextContributionDate: null });
  });

  it("the setup notice got lost: the gift is found at Stripe and stopped", async () => {
    const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null, stripeConnectedAccountId: null });
    await prisma.organizationMemberStripeCustomer.create({ data: { organizationId: orgA, userId: donor, stripeConnectedAccountId: "acct_simulated", stripeCustomerId: `cus_lost_${stamp}` } });
    const { listGiftsOfPerson } = await import("@/lib/giving/recurring-cancellation");
    expect((await listGiftsOfPerson(donor)).map((g) => g.id)).toContain(row.id);
    state.subs.set("sub_lost", "active");
    state.customers = [{ customer: `cus_lost_${stamp}`, id: "sub_lost", metadata: { scheduleId: row.id } }];
    state.fault = "down";
    expect((await web(row.id)).status).toBe(503);
    state.fault = "";
    expect((await web(row.id)).status).toBe(200);
    expect(state.subs.get("sub_lost")).toBe("canceled");
    expect(await read(row.id)).toMatchObject({ status: "CANCELLED", providerSubscriptionId: "sub_lost" });
  });

  it("the notice arrives while the search is running: not closed, and a second try stops it", async () => {
    const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
    state.subs.set("sub_between", "active");
    state.customers = [];
    // Between the two steps of the notice: linked, but not yet active.
    state.duringList = () => prisma.recurringContributionSchedule.update({ where: { id: row.id }, data: { providerSubscriptionId: "sub_between", stripeConnectedAccountId: "acct_simulated" } });
    expect((await web(row.id)).status).toBe(409);
    state.duringList = null;
    expect((await read(row.id)).status).toBe("PENDING_SETUP");
    await prisma.recurringContributionSchedule.update({ where: { id: row.id }, data: { status: "ACTIVE" } });
    expect((await web(row.id)).status).toBe(200);
    expect(state.subs.get("sub_between")).toBe("canceled");
  });

  it("an old payment account that is gone doesn't hide a gift in the new one", async () => {
    await prisma.organizationMemberStripeCustomer.create({ data: { organizationId: orgA, userId: donor, stripeConnectedAccountId: "acct_gone", stripeCustomerId: `cus_gone_${stamp}`, createdAt: new Date(0) } });
    const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
    state.customers = [];
    const refused = await web(row.id);
    expect(refused.status).toBe(503);
    expect((await read(row.id)).status).toBe("PENDING_SETUP");
    state.subs.set("sub_new_account", "active");
    state.customers = [{ customer: `cus_lost_${stamp}`, id: "sub_new_account", metadata: { scheduleId: row.id } }];
    expect((await web(row.id)).status).toBe(200);
    expect(state.subs.get("sub_new_account")).toBe("canceled");
    await prisma.organizationMemberStripeCustomer.deleteMany({ where: { stripeCustomerId: `cus_gone_${stamp}` } });
  });

  it("cancelled before the payment page was finished: what starts later is stopped, or shown as still running", async () => {
    const { linkScheduleFromCheckout } = await import("@/lib/giving/recurring");
    for (const fault of ["", "down"] as const) {
      const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
      expect((await web(row.id)).status).toBe(200);
      expect(state.mails).toEqual([]);
      const sub = `sub_late_${stamp}_${fault}`;
      state.subs.set(sub, "active");
      state.fault = fault;
      const notice = () => linkScheduleFromCheckout({ scheduleId: row.id, organizationId: orgA, providerSubscriptionId: sub, providerCustomerId: null, stripeConnectedAccountId: "acct_simulated" });
      if (fault) await expect(notice()).rejects.toThrow(/NOT cancelled/); // so that it is delivered again
      else await notice();
      state.fault = "";
      expect(state.subs.get(sub)).toBe(fault ? "active" : "canceled");
      expect((await read(row.id)).status).toBe(fault ? "ACTIVE" : "CANCELLED");
      expect(state.mails).toHaveLength(1);
      expect(state.mails[0].text).toContain(fault ? "still running at the payment provider" : "is cancelled");
      const { listGiftsOfPerson } = await import("@/lib/giving/recurring-cancellation");
      expect((await listGiftsOfPerson(donor)).find((g) => g.id === row.id)?.cancellationRequestedAt != null).toBe(Boolean(fault));
      state.mails = [];
      // The same notice again: it finishes what had failed, and otherwise nobody is told twice.
      await notice();
      expect(state.subs.get(sub)).toBe("canceled");
      expect(await read(row.id)).toMatchObject({ status: "CANCELLED", cancelReason: "not_given" });
      expect(state.mails).toHaveLength(fault ? 1 : 0);
      expect(await audits(row.id, "giving.recurring_started")).toBe(0);
    }
  });

  it("Stripe's notice arrives while a request waits: the unpaid renewal is stopped and the donor is told", async () => {
    const row = await gift({ status: "PAYMENT_FAILED" });
    state.invoices = [{ id: "in_wait", subscription: row.providerSubscriptionId, status: "open", auto_advance: true, payment_intent: null }];
    state.fault = "invoices_down";
    expect((await web(row.id)).status).toBe(503);
    state.fault = "";
    const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
    const notice = { providerSubscriptionId: row.providerSubscriptionId, providerStatus: "canceled", cancelAtPeriodEnd: false, deleted: true };
    await syncScheduleFromSubscription(notice);
    await syncScheduleFromSubscription(notice);
    expect(state.invoices[0].status).toBe("void");
    expect((await read(row.id)).status).toBe("CANCELLED");
    expect(state.mails).toHaveLength(1);
  });

  it("Stripe's notice closes the gift, but the unpaid renewal can't be stopped: still shown as waiting, and can be finished", async () => {
    const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
    const { listGiftsOfPerson, listRunningGifts } = await import("@/lib/giving/recurring-cancellation");
    for (const noticeFirst of [true, false]) {
      state.mails = [];
      const row = await gift({ status: "PAYMENT_FAILED" });
      const notice = { providerSubscriptionId: row.providerSubscriptionId, providerStatus: "canceled", cancelAtPeriodEnd: false, deleted: true };
      state.invoices = [{ id: `in_first_${noticeFirst}`, subscription: row.providerSubscriptionId, status: "open", auto_advance: true, payment_intent: null }];
      state.fault = "invoices_down";
      const failing = () => syncScheduleFromSubscription(notice).catch(() => null);
      const answers = noticeFirst ? await Promise.all([web(row.id), failing()]) : [await web(row.id), await failing()];
      expect((answers[0] as Response).status).toBe(503);
      // The state a request leaves when the process stops halfway.
      await prisma.recurringContributionSchedule.update({ where: { id: row.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      for (const list of [await listGiftsOfPerson(donor), await listRunningGifts(orgA)]) {
        expect(list.find((g: { id: string }) => g.id === row.id)?.cancellationRequestedAt).toBeTruthy();
      }
      expect(state.mails).toEqual([]);
      // While that goes on failing, the notice isn't taken as done.
      await expect(syncScheduleFromSubscription(notice)).rejects.toThrow(/NOT cancelled/);
      state.fault = "";
      if (noticeFirst) await syncScheduleFromSubscription(notice);
      else expect((await web(row.id)).status).toBe(200);
      expect(state.invoices[0].status).toBe("void");
      expect(state.mails).toHaveLength(1);
      expect((await listGiftsOfPerson(donor)).find((g) => g.id === row.id)?.cancellationRequestedAt).toBeNull();
      expect((await listRunningGifts(orgA)).some((g) => g.id === row.id)).toBe(false);
    }
  });

  describe("closed in Unestra, but running at Stripe", () => {
    const closed = (extra: Record<string, unknown> = {}) => gift({ status: "CANCELLED", cancelledAt: new Date(), cancelReason: "not_given", nextContributionDate: null, ...extra });
    const paid = (sub: string, invoice: string) => ({ providerSubscriptionId: sub, providerInvoiceId: `${invoice}_${stamp}`, amountPaidCents: 2500, currency: "usd", periodEnd: 1_900_000_000, paymentIntentId: `pi_${invoice}_${stamp}` });

    it("a payment on it is recorded, and the gift is stopped, also when that only works at the second delivery", async () => {
      const giving = await import("@/lib/giving/recurring");
      const row = await closed();
      state.fault = "down";
      await expect(giving.recordRecurringInvoicePaid(paid(row.providerSubscriptionId, "in_closed"))).rejects.toThrow();
      expect(await prisma.contribution.count({ where: { recurringScheduleId: row.id } })).toBe(1);
      state.fault = "";
      expect((await giving.recordRecurringInvoicePaid(paid(row.providerSubscriptionId, "in_closed"))).outcome).toBe("DUPLICATE");
      expect(await prisma.contribution.count({ where: { recurringScheduleId: row.id } })).toBe(1);
      expect(state.subs.get(row.providerSubscriptionId)).toBe("canceled");
      expect((await read(row.id)).status).toBe("CANCELLED");
    });

    it("Stripe answers the question but not the cancellation: the next notice finishes it, whatever it is about", async () => {
      const giving = await import("@/lib/giving/recurring");
      const update = (sub: string) => giving.syncScheduleFromSubscription({ providerSubscriptionId: sub, providerStatus: "active", cancelAtPeriodEnd: false, deleted: false });
      for (const [i, again] of [
        (sub: string) => giving.recordRecurringInvoicePaid(paid(sub, "in_half_0")), // the same notice
        (sub: string) => giving.recordRecurringInvoicePaid(paid(sub, "in_half_next")), // the next month
        update,
      ].entries()) {
        state.mails = [];
        const row = await closed();
        state.fault = "cancel_down";
        await expect(giving.recordRecurringInvoicePaid(paid(row.providerSubscriptionId, `in_half_${i}`))).rejects.toThrow(/NOT cancelled/);
        expect((await read(row.id)).status).toBe("ACTIVE");
        await expect(again(row.providerSubscriptionId)).rejects.toThrow(/NOT cancelled/);
        expect(state.mails.map((m) => m.text.includes("still running"))).toEqual([true]); // told once
        expect(await audits(row.id, "giving.recurring_cancel_requested")).toBe(1);
        state.fault = "";
        await again(row.providerSubscriptionId);
        expect(state.subs.get(row.providerSubscriptionId)).toBe("canceled");
        expect((await read(row.id)).status).toBe("CANCELLED");
        expect(state.mails).toHaveLength(2);
      }
    });

    it("a checkout can't replace the subscription of a running gift, and one set-up is noted once", async () => {
      const giving = await import("@/lib/giving/recurring");
      const link = (scheduleId: string, sub: string) => giving.linkScheduleFromCheckout({ scheduleId, organizationId: orgA, providerSubscriptionId: sub, providerCustomerId: null, stripeConnectedAccountId: "acct_simulated" });
      const row = await gift();
      expect(await link(row.id, "sub_replacement")).toBe("REJECTED");
      expect((await read(row.id)).providerSubscriptionId).toBe(row.providerSubscriptionId);
      const fresh = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
      expect([await link(fresh.id, "sub_fresh"), await link(fresh.id, "sub_fresh")]).toEqual(["LINKED", "LINKED"]);
      expect(await audits(fresh.id, "giving.recurring_started")).toBe(1);
    });

    it("asking again while Stripe is away doesn't claim that it was checked", async () => {
      const row = await closed();
      state.fault = "down";
      const response = await web(row.id);
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatch(/couldn't check/);
      expect((await read(row.id)).status).toBe("CANCELLED");
    });

    it("a notice about the subscription stops it, and so does asking again", async () => {
      const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
      const [first, second] = [await closed(), await closed()];
      await syncScheduleFromSubscription({ providerSubscriptionId: first.providerSubscriptionId, providerStatus: "active", cancelAtPeriodEnd: false, deleted: false });
      expect((await web(second.id)).status).toBe(200);
      for (const row of [first, second]) {
        expect(state.subs.get(row.providerSubscriptionId)).toBe("canceled");
        expect((await read(row.id)).status).toBe("CANCELLED");
      }
    });

    it("the set-up notice never came: asking again finds it, and any later notice about the subscription links it", async () => {
      const { syncScheduleFromSubscription } = await import("@/lib/giving/recurring");
      const asked = await closed({ providerSubscriptionId: null, stripeConnectedAccountId: null });
      state.subs.set("sub_hidden", "active");
      state.customers = [{ customer: `cus_lost_${stamp}`, id: "sub_hidden", metadata: { scheduleId: asked.id } }];
      expect((await web(asked.id)).status).toBe(200);
      expect(state.subs.get("sub_hidden")).toBe("canceled");

      const [late, fresh] = [await closed({ providerSubscriptionId: null }), await gift({ status: "PENDING_SETUP", providerSubscriptionId: null })];
      const notice = (scheduleId: string, organizationId: string, sub: string, providerStatus = "active") =>
        syncScheduleFromSubscription({ providerSubscriptionId: sub, providerStatus, cancelAtPeriodEnd: false, deleted: false, setup: { scheduleId, organizationId, providerCustomerId: null, stripeConnectedAccountId: "acct_simulated" } });
      for (const sub of ["sub_l", "sub_f"]) state.subs.set(sub, "active");
      expect(await notice(late.id, orgB, "sub_l")).toBe("NOT_GIVING"); // another organization's account
      expect(await notice(fresh.id, orgA, "sub_f", "incomplete")).toBe("NOT_GIVING");
      expect(state.subs.get("sub_l")).toBe("active");
      await notice(late.id, orgA, "sub_l");
      expect(state.subs.get("sub_l")).toBe("canceled");
      expect((await read(late.id)).status).toBe("CANCELLED");
      await notice(fresh.id, orgA, "sub_f");
      expect(await read(fresh.id)).toMatchObject({ status: "ACTIVE", providerSubscriptionId: "sub_f" });
      expect(state.subs.get("sub_f")).toBe("active"); // nobody asked to stop this one
      // A second subscription can't take over a gift that is linked.
      expect(await notice(fresh.id, orgA, "sub_other")).toBe("NOT_GIVING");
    });

    it("a request that failed while the gift was being set up is finished when the set-up notice comes", async () => {
      const { linkScheduleFromCheckout } = await import("@/lib/giving/recurring");
      const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
      state.fault = "down";
      expect((await staff(row.id)).status).toBe(503);
      state.fault = "";
      state.subs.set("sub_after_request", "active");
      await linkScheduleFromCheckout({ scheduleId: row.id, organizationId: orgA, providerSubscriptionId: "sub_after_request", providerCustomerId: null, stripeConnectedAccountId: "acct_simulated" });
      expect(state.subs.get("sub_after_request")).toBe("canceled");
      expect(await read(row.id)).toMatchObject({ status: "CANCELLED", cancelReason: "cancelled_by_staff" });
      expect(state.mails[0].text).toContain("by Gift Stop a");
    });

    it("two requests at once, one finding nothing: the gift found by the other isn't hidden when stopping it fails", async () => {
      const row = await gift({ status: "PENDING_SETUP", providerSubscriptionId: null });
      state.subs.set("sub_interleaved", "active");
      state.customers = [{ customer: `cus_lost_${stamp}`, id: "sub_interleaved", metadata: { scheduleId: row.id } }];
      state.duringList = async () => {
        await prisma.recurringContributionSchedule.update({ where: { id: row.id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: "not_given" } });
        state.fault = "down"; // from here on
      };
      const response = await web(row.id);
      state.duringList = null;
      state.fault = "";
      expect(response.status).toBe(503);
      expect((await read(row.id)).status).toBe("ACTIVE");
      expect((await web(row.id)).status).toBe(200);
      expect(state.subs.get("sub_interleaved")).toBe("canceled");
    });

    it("linked but still being set up, and a first payment that expired: both can be closed", async () => {
      const [linked, expired] = [await gift({ status: "PENDING_SETUP" }), await gift()];
      state.subs.set(expired.providerSubscriptionId, "incomplete_expired");
      expect((await web(linked.id)).status).toBe(200);
      expect(state.subs.get(linked.providerSubscriptionId)).toBe("canceled");
      expect((await web(expired.id)).status).toBe(200);
      expect((await read(expired.id)).status).toBe("CANCELLED");
    });
  });

  it("a payment, a failure notice and a cancellation at the same moment: it stays cancelled", async () => {
    const giving = await import("@/lib/giving/recurring");
    for (let i = 0; i < 8; i++) {
      const row = await gift();
      const sub = row.providerSubscriptionId;
      await Promise.all([
        giving.recordRecurringInvoicePaid({ providerSubscriptionId: sub, providerInvoiceId: `in_race_${stamp}_${i}`, amountPaidCents: 2500, currency: "usd", periodEnd: 1_900_000_000, paymentIntentId: `pi_race_${stamp}_${i}` }),
        giving.markRecurringInvoiceFailed({ providerSubscriptionId: sub, requiresAction: false }),
        web(row.id),
      ]);
      expect(await read(row.id)).toMatchObject({ status: "CANCELLED", nextContributionDate: null });
    }
  });

  it("leaves the organization's own plan and the person's other gifts alone", async () => {
    const [stop, keep] = [await gift(), await gift({ organizationId: orgB })];
    const plan = await prisma.subscription.create({ data: { organizationId: orgB, stripeSubscriptionId: `sub_plan_${stamp}`, stripeCustomerId: `cus_${stamp}`, plan: "pta_monthly", status: "active" } });
    state.subs.set(plan.stripeSubscriptionId, "active");
    await web(stop.id);
    expect(state.subs.get(plan.stripeSubscriptionId)).toBe("active");
    expect(await prisma.subscription.findUnique({ where: { id: plan.id } })).toEqual(plan);
    expect((await read(keep.id)).status).toBe("ACTIVE");
  });
});
