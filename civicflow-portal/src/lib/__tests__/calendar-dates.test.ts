import { afterEach, describe, expect, it } from "vitest";
import {
  addDays, calendarDay, dayRanges, formatDate, formatDateTime, momentFromInput, momentFromWallClock, storedDay, storedDayOf, wallClockInputValue,
} from "@/lib/calendar-dates";
import { resolveOrgWallTimeToUtc } from "@/lib/labs/pta/volunteer-hours/timezone";

const NJ = "America/New_York";
const ZONES = ["UTC", NJ, "America/Los_Angeles", "Pacific/Honolulu", "Europe/Berlin", "Asia/Kolkata", "Pacific/Auckland", "Pacific/Kiritimati"];
const SERVERS = ["UTC", NJ, "Asia/Tokyo"];
const original = process.env.TZ;
afterEach(() => { process.env.TZ = original; });

type Filter = { equals?: Date; gte?: Date; gt?: Date; lt?: Date };
const matches = (value: Date, filters: object[]) =>
  (filters as Filter[]).some((f) => (!f.equals || +value === +f.equals) && (!f.gte || value >= f.gte) && (!f.gt || value > f.gt) && (!f.lt || value < f.lt));

describe.each(SERVERS)("dates on a server or browser in %s", (server) => {
  it("shows a typed day as typed, however a form stored it", () => {
    process.env.TZ = server;
    for (const zone of ZONES) {
      for (const day of ["2026-12-31", "2027-01-01", "2026-03-08", "2026-11-01", "1961-07-04"]) {
        for (const stored of [`${day}T00:00:00.000Z`, `${day}T12:00:00.000Z`, `${day}T23:59:59.999Z`, day]) {
          expect(calendarDay(stored, zone)).toBe(day);
        }
        // A form that stored its browser's midnight. Twelve hours from UTC that is noon UTC, so it can't be told apart there.
        if (!zone.startsWith("Pacific/")) expect(calendarDay(momentFromWallClock(day, zone), zone)).toBe(day);
        expect(calendarDay(storedDay(day), zone)).toBe(day);
      }
    }
    expect(formatDate("2026-12-31T00:00:00.000Z", NJ)).toBe("Dec 31, 2026");
    expect(formatDate(null, NJ)).toBe("Not recorded");
  });

  it("puts a payment at 8:30 pm on 31 December in New Jersey in that year", () => {
    process.env.TZ = server;
    const moment = momentFromWallClock("2026-12-31T20:30", NJ);
    expect(moment.toISOString()).toBe("2027-01-01T01:30:00.000Z");
    expect(calendarDay(moment, NJ)).toBe("2026-12-31");
    expect(storedDayOf(moment, NJ).toISOString()).toBe("2026-12-31T12:00:00.000Z");
    expect(formatDateTime(moment, NJ)).toBe("Dec 31, 2026, 8:30 PM");
    expect(matches(moment, dayRanges("2026-01-01", "2026-12-31", NJ)!)).toBe(true);
    expect(matches(moment, dayRanges("2027-01-01", null, NJ)!)).toBe(false);
  });

  it("reads and writes the organization's clock, also on the days it changes", () => {
    process.env.TZ = server;
    for (const wall of ["2026-03-08T01:30", "2026-03-08T03:00", "2026-03-08T05:00", "2026-11-01T00:30", "2026-11-01T02:00", "2026-11-01T05:00", "2026-07-04T12:00"]) {
      expect(wallClockInputValue(momentFromWallClock(wall, NJ), NJ)).toBe(wall);
      expect(resolveOrgWallTimeToUtc(wall, NJ)).toEqual(momentFromWallClock(wall, NJ));
    }
    expect(momentFromWallClock("2026-03-08T05:00", NJ).toISOString()).toBe("2026-03-08T09:00:00.000Z");
    expect(momentFromWallClock("2026-11-01T05:00", NJ).toISOString()).toBe("2026-11-01T10:00:00.000Z");
    // Skipped in spring; twice in autumn.
    expect(momentFromWallClock("2026-03-08T02:30", NJ).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(momentFromWallClock("2026-11-01T01:30", NJ).toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(momentFromInput("2026-07-04T12:00", NJ).toISOString()).toBe("2026-07-04T16:00:00.000Z");
    expect(momentFromInput("2026-07-04T12:00:00.000Z", NJ).toISOString()).toBe("2026-07-04T12:00:00.000Z");
  });
});

it("filters exactly the days it shows, in every zone", () => {
  const ranges: [string | null, string | null][] = [["2026-03-08", "2026-03-08"], ["2026-11-01", "2026-11-01"], ["2026-12-31", "2026-12-31"], ["2027-01-01", null], [null, "2026-12-31"], ["2026-10-31", "2026-11-02"]];
  for (const zone of ZONES) {
    for (const [from, to] of ranges) {
      const filters = dayRanges(from, to, zone)!;
      for (const edge of [from, to].filter((day): day is string => Boolean(day))) {
        const first = Date.parse(`${addDays(edge, -2)}T00:00:00.000Z`);
        for (let minutes = 0; minutes < 5 * 24 * 60; minutes += 30) {
          for (const nudge of [0, -1, 1]) {
            const value = new Date(first + minutes * 60_000 + nudge);
            const day = calendarDay(value, zone);
            expect([value.toISOString(), zone, matches(value, filters)]).toEqual([value.toISOString(), zone, (!from || day >= from) && (!to || day <= to)]);
          }
        }
      }
    }
  }
});
