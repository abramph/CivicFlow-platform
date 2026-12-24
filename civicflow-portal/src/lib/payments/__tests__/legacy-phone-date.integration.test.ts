import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Phone apps before 1.2.0 send tomorrow as "today" in the evening. The real
 * routes and a real database; everybody is made up.
 * Skipped by default; run like payment-day.integration.test.ts.
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const who = vi.hoisted(() => ({ org: "", user: "", member: "", household: "" }));

vi.mock("@/lib/mail", async (original) => ({ ...(await original<object>()), sendEmail: async () => ({ delivered: false }) }));
vi.mock("@/lib/notifications/send", async (original) => ({ ...(await original<object>()), sendOrganizationMemberPush: async () => undefined }));
vi.mock("@/lib/rate-limit", async (original) => ({ ...(await original<object>()), requireRateLimit: async () => null }));
vi.mock("@/lib/mobile-admin-payments", async (original) => ({ ...(await original<object>()), requireMobilePaymentsPermission: async () => ({ userId: who.user, email: "officer@example.test" }) }));
vi.mock("@/lib/mobile-auth", async (original) => ({
  ...(await original<object>()),
  requireMobileAuth: async () => ({ userId: who.user }),
  requireMobileMembership: async () => ({ organizationId: who.org, memberId: who.member }),
  requireMobilePtaHouseholdAccess: async () => ({ organizationId: who.org, session: { userId: who.user }, adult: { householdId: who.household } }),
}));

describe.skipIf(!RUN)("the evening date of older phone apps", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const EVENING = "2026-12-24T00:30:00Z"; // 7:30 pm on the 23rd in New Jersey
  const sent = (day: string) => new Date(day).toISOString(); // as the app does it
  const at = (moment: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(moment) });
  const request = (body: BodyInit, headers: Record<string, string>) => new Request("http://portal.test/x", { method: "POST", body, headers });
  const json = (body: object, headers: Record<string, string>) => request(JSON.stringify({ organizationId: who.org, ...body }), { "content-type": "application/json", ...headers });

  const routes = {
    dues: async (day: string, headers = {}, extra = {}) =>
      (await import("@/app/api/mobile/admin/dues/payments/route")).POST(json({ memberId: who.member, amount: 20, paymentDate: day, method: "CASH", ...extra }, headers)),
    gift: async (day: string, headers = {}) =>
      (await import("@/app/api/mobile/admin/contributions/route")).POST(json({ memberId: who.member, amount: 20, contributionDate: day, paymentMethod: "CASH", source: "MANUAL" }, headers)),
    family: async (day: string, headers = {}, paymentMethod = "CASH") =>
      (await import("@/app/api/mobile/pta/dues/report-payment/route")).POST(json({ amountCents: 2000, paymentMethod, paymentDate: day }, headers)),
    report: async (day: string, headers = {}, paymentMethod = "CASH") => {
      const form = new FormData();
      for (const [name, value] of Object.entries({ organizationId: who.org, amount: "20", paymentMethod, paymentDate: day })) form.set(name, value);
      return (await import("@/app/api/mobile/report-payment/route")).POST(request(form, headers));
    },
  };
  type Name = keyof typeof routes;
  const ALL: Name[] = ["dues", "gift", "family", "report"];
  const stored = async (name: Name) => {
    const [table, field] = name === "dues" ? ["duesPayment", "paymentDate"] : name === "gift" ? ["contribution", "contributionDate"] : ["paymentReport", "paymentDate"];
    const row = await prisma[table].findFirst({ where: { organizationId: who.org } });
    return row && { id: row.id, day: row[field].toISOString().slice(0, 10) };
  };
  const corrections = () => prisma.auditEvent.findMany({ where: { organizationId: who.org, action: "payment.phone_date_corrected" } });
  const zone = (timezone: string) => prisma.orgSettings.update({ where: { organizationId: who.org }, data: { timezone } });

  beforeAll(async () => {
    prisma = (await import("@/lib/prisma")).prisma;
    const stamp = `${Date.now()}`;
    who.org = (await prisma.organization.create({ data: { slug: `phone-date-${stamp}`, name: "Phone Date", primaryVertical: "PTA", organizationType: "PTA", billingExempt: true } })).id;
    await prisma.orgSettings.create({ data: { organizationId: who.org, contributionsEnabled: true, timezone: "America/New_York" } });
    who.user = (await prisma.user.create({ data: { email: `phone-date-${stamp}@example.test`, passwordHash: "x" } })).id;
    who.member = (await prisma.orgMember.create({ data: { organizationId: who.org, firstName: "Dana", lastName: "Fictional" } })).id;
    who.household = (await prisma.ptaHousehold.create({ data: { organizationId: who.org, displayName: "Fictional family", schoolYear: "2026-2027", orgMemberId: who.member } })).id;
  });
  beforeEach(async () => {
    for (const table of ["duesPayment", "contribution", "paymentReport", "auditEvent"]) await prisma[table].deleteMany({ where: { organizationId: who.org } });
    await zone("America/New_York");
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    for (const table of ["duesPayment", "contribution", "paymentReport", "auditEvent"]) await prisma[table].deleteMany({ where: { organizationId: who.org } });
    await prisma.organization.delete({ where: { id: who.org } });
    await prisma.user.delete({ where: { id: who.user } });
  });

  it.each(ALL)("%s: recorded as today, and both days are in the audit log", async (name) => {
    at(EVENING);
    expect((await routes[name](sent("2026-12-24"))).status).toBeLessThan(300);
    const row = await stored(name);
    expect(row?.day).toBe("2026-12-23");
    const log = await corrections();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorId: who.user, resourceId: row?.id, after: { receivedDay: "2026-12-24", recordedDay: "2026-12-23", timeZone: "America/New_York" } });
  });

  it.each(ALL)("%s: any other later day is refused and nothing is written", async (name) => {
    at(EVENING);
    for (const day of ["2026-12-25", "2027-12-24"]) expect((await routes[name](sent(day))).status).toBe(400);
    // Not how the old apps send a day.
    expect((await routes[name]("2026-12-24T12:00:00.000Z")).status).toBe(400);
    expect(await stored(name)).toBeNull();
    expect(await corrections()).toEqual([]);
  });

  it.each(ALL)("%s: app 1.2.0 is held to the rule", async (name) => {
    at(EVENING);
    expect((await routes[name](sent("2026-12-24"), { "x-app-version": "1.2.0" })).status).toBe(400);
    expect(await stored(name)).toBeNull();
  });

  it.each(ALL)("%s: by day, tomorrow was typed on purpose and is refused", async (name) => {
    at("2026-12-23T18:00:00Z");
    expect((await routes[name](sent("2026-12-24"))).status).toBe(400);
    expect(await stored(name)).toBeNull();
  });

  it.each(ALL)("%s: today and earlier days stay as sent", async (name) => {
    at(EVENING);
    expect((await routes[name](sent("2026-12-20"))).status).toBeLessThan(300);
    expect((await stored(name))?.day).toBe("2026-12-20");
    expect(await corrections()).toEqual([]);
  });

  it.each(["family", "report"] as const)("%s: a check dated tomorrow keeps its day", async (name) => {
    at(EVENING);
    expect((await routes[name](sent("2026-12-24"), {}, "CHECK")).status).toBeLessThan(300);
    expect((await stored(name))?.day).toBe("2026-12-24");
    expect(await corrections()).toEqual([]);
  });

  it("follows the organization's time zone, over the turn of the year too", async () => {
    await zone("Pacific/Honolulu");
    at("2027-01-01T05:30:00Z"); // 7:30 pm on 31 December
    expect((await routes.dues(sent("2027-01-01"))).status).toBe(201);
    expect((await stored("dues"))?.day).toBe("2026-12-31");
    await prisma.duesPayment.deleteMany({ where: { organizationId: who.org } });
    await zone("Asia/Tokyo"); // already 1 January there: nothing to correct
    expect((await routes.dues(sent("2027-01-01"))).status).toBe(201);
    expect((await stored("dues"))?.day).toBe("2027-01-01");
    expect(await corrections()).toHaveLength(1);
  });

  it("the same payment sent twice is still caught", async () => {
    at(EVENING);
    expect((await routes.dues(sent("2026-12-24"))).status).toBe(201);
    // The database writes the real time, not this test's.
    await prisma.duesPayment.updateMany({ where: { organizationId: who.org }, data: { createdAt: new Date(EVENING) } });
    expect((await routes.dues(sent("2026-12-24"))).status).toBe(409);
    expect(await prisma.duesPayment.count({ where: { organizationId: who.org } })).toBe(1);
  });
});
