import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The server's (or browser's) own time zone must never change what is stored
 * or shown. Everything here runs three times, on a clock in UTC, in New York
 * and in Tokyo, for one organization in New Jersey.
 */
const db = vi.hoisted(() => ({ create: vi.fn(), signups: vi.fn(), sendEmail: vi.fn(async () => ({ sent: true })) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgSettings: { findUnique: async () => ({ timezone: "America/New_York" }) },
    event: { create: db.create },
    campaign: { create: db.create },
    ptaVolunteerSignup: { findMany: db.signups, update: vi.fn() },
    orgMember: { findMany: async () => [] },
    organizationMembership: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/audit", () => ({ createAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/mail", () => ({ sendEmail: db.sendEmail }));
vi.mock("@/lib/subscription-gate", async (original) => ({ ...(await original<object>()), resolveOrganizationAccess: async () => ({ allowed: true }) }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: "org-1", session: { userId: "u1", userEmail: "staff@example.test" }, can: () => true }),
}));

import { POST as createEventRoute } from "@/app/api/events/route";
import { POST as createCampaignRoute } from "@/app/api/campaigns/route";
import { Timeline } from "@/components/app/Timeline";
import { OrganizationTime } from "@/components/OrganizationTime";
import { calendarDay, expiryFromInput, storedDayFromText, storedDayOf, wallClockInputValue } from "@/lib/calendar-dates";
import { formatDate, formatDateTime, formatMomentDate } from "@/lib/formatting";
import { sendVolunteerRemindersForOrganization } from "@/lib/labs/pta/volunteer-reminders";
import { calculateAge } from "@/lib/member-filters";

const NJ = "America/New_York";
const before = process.env.TZ;
afterAll(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
});
const post = (route: (request: Request) => Promise<Response>, body: object) =>
  route(new Request("https://portal.test/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

describe.each([["UTC", 0], ["America/New_York", 240], ["Asia/Tokyo", -540]])("on a clock in %s", (zone, offset) => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TZ = zone;
    db.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "row-1", ...data }));
  });

  it("really runs on that clock", () => {
    expect(new Date("2026-07-04T00:00:00Z").getTimezoneOffset()).toBe(offset);
  });

  it.each([
    ["2026-03-08", "2026-03-08T16:00:00.000Z", "Mar 8, 2026"],
    ["2026-07-04", "2026-07-04T16:00:00.000Z", "Jul 4, 2026"],
    ["2026-11-01", "2026-11-01T17:00:00.000Z", "Nov 1, 2026"],
  ])("an event typed as noon on %s is noon in New Jersey, in the form, on a page and in a mail", async (day, stored, printed) => {
    expect((await post(createEventRoute, { title: "Picnic", status: "upcoming", startAt: `${day}T12:00`, endAt: `${day}T13:30` })).status).toBe(201);
    const startAt: Date = db.create.mock.calls[0][0].data.startAt;
    expect(startAt.toISOString()).toBe(stored);
    // A phone app that sends the instant gets the same.
    await post(createEventRoute, { title: "Picnic", status: "upcoming", startAt: stored });
    expect(db.create.mock.calls[1][0].data.startAt.toISOString()).toBe(stored);

    expect(wallClockInputValue(startAt, NJ)).toBe(`${day}T12:00`);
    expect(formatDateTime(startAt, NJ)).toBe(`${printed}, 12:00 PM`);
    // A client component, as the server prints it and as this clock's browser would.
    const page = renderToStaticMarkup(
      createElement(
        (props: { zone: string }) => OrganizationTime({ timeZone: props.zone, children: createElement(Timeline, { entries: [{ id: "1", title: "Picnic", occurredAt: stored, eventTypeLabel: "Event" }] }) }),
        { zone: NJ }
      )
    );
    expect(page).toContain(`${printed}, 12:00 PM`);

    db.signups.mockResolvedValueOnce([
      {
        id: "s1",
        householdAdult: { name: "Pat Example", email: "pat@example.test" },
        slot: { startAt, endAt: null, label: "Setup", locationOverride: null, opportunity: { title: "Picnic", instructions: null, organization: { name: "Fictional PTA" } } },
      },
    ]);
    await sendVolunteerRemindersForOrganization("org-1");
    const mail = JSON.stringify(db.sendEmail.mock.calls[0]);
    expect(mail).toContain(printed.replace("Mar", "March").replace("Jul", "July").replace("Nov", "November"));
    expect(mail).toMatch(/12:00\sPM/);
  });

  it("an evening event isn't mistaken for a day because it is midnight in UTC", () => {
    expect(formatMomentDate("2026-07-05T00:00:00.000Z", NJ)).toBe("Jul 4, 2026");
  });

  it("campaign dates stay the days that were typed, also from an older form", async () => {
    expect((await post(createCampaignRoute, { name: "Roof", status: "active", startDate: "2026-03-08", endDate: "2026-11-01" })).status).toBe(201);
    const { startDate, endDate } = db.create.mock.calls[0][0].data;
    expect(startDate.toISOString()).toBe("2026-03-08T12:00:00.000Z");
    expect([calendarDay(startDate, NJ), calendarDay(endDate, NJ)]).toEqual(["2026-03-08", "2026-11-01"]);
    expect([formatDate(startDate, NJ), formatDate(endDate, NJ)]).toEqual(["Mar 8, 2026", "Nov 1, 2026"]);
    // The old form sent the browser's midnight.
    await post(createCampaignRoute, { name: "Roof", status: "active", startDate: "2026-07-04T04:00:00.000Z" });
    expect(formatDate(db.create.mock.calls[1][0].data.startDate, NJ)).toBe("Jul 4, 2026");
  });

  it("a birth date is the day that was typed, and the age changes on the birthday in New Jersey", () => {
    for (const birth of [new Date("2010-03-15"), new Date("2010-03-15T12:00:00.000Z")]) {
      expect(formatDate(birth, NJ)).toBe("Mar 15, 2010");
      expect(calculateAge(birth, NJ, "2026-03-14")).toBe(15);
      expect(calculateAge(birth, NJ, "2026-03-15")).toBe(16);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-15T03:30:00.000Z")); // 11:30 pm on the 14th
      expect(calculateAge(new Date("2010-03-15"), NJ)).toBe(15);
      vi.setSystemTime(new Date("2026-03-15T04:30:00.000Z"));
      expect(calculateAge(new Date("2010-03-15"), NJ)).toBe(16);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an imported spreadsheet date is the day in the cell", () => {
    for (const cell of ["2014-03-15", "3/15/2014", "March 15, 2014", "2014-03-15T00:00:00.000Z"]) {
      expect(formatDate(storedDayFromText(cell), NJ)).toBe("Mar 15, 2014");
    }
    expect(storedDayFromText("no date")).toBeNull();
  });

  it("a gift at 8:30 pm on 31 December in New Jersey is dated that day", () => {
    const day = storedDayOf(new Date("2027-01-01T01:30:00.000Z"), NJ);
    expect(day.toISOString()).toBe("2026-12-31T12:00:00.000Z");
    expect(formatDate(day, NJ)).toBe("Dec 31, 2026");
  });

  it("a payment link works until its last day is over in New Jersey", () => {
    expect(expiryFromInput("2026-07-04", NJ).toISOString()).toBe("2026-07-05T03:59:59.999Z");
    expect(calendarDay(expiryFromInput("2026-07-04", NJ), NJ)).toBe("2026-07-04");
  });
});
