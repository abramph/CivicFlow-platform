import type { Prisma } from "@prisma/client";

/**
 * THE rules for dates. No database and no server imports, so pages, client
 * components, exports, mails and tests share them. Nothing here depends on the
 * time zone of the server or the browser.
 *
 * 1. A DAY (due date, payment date, birth date, school date) is what somebody
 *    typed. Our forms have stored it in several ways, all still in the
 *    database: 00:00 UTC (household forms, imports), 12:00 UTC (most staff
 *    forms) and the last millisecond of a UTC day (generated periods). Those
 *    three stamps mean the UTC day. Any other time of day is a real moment (a
 *    card payment, a form that stored its browser's midnight) and means the
 *    day it was in the organization's time zone.
 * 2. A MOMENT (event start, "recorded at") is shown in the organization's time
 *    zone.
 *
 * New code stores a day with storedDay().
 */

export const DEFAULT_TIME_ZONE = "America/New_York";
/** The administration of the whole platform spans organizations, so it uses one fixed clock. */
export const PLATFORM_TIME_ZONE = "UTC";
export const NOT_RECORDED = "Not recorded";

type DateValue = Date | string | null | undefined;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STAMPS = [0, DAY_MS / 2, DAY_MS - 1];

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** A zone we can calculate with, whatever was once saved in the settings. */
export const usableTimeZone = (value: string | null | undefined) => (value && isTimeZone(value) ? value : DEFAULT_TIME_ZONE);

function toDate(value: DateValue): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const isStamp = (time: number) => STAMPS.includes(((time % DAY_MS) + DAY_MS) % DAY_MS);
const utcDay = (date: Date) => date.toISOString().slice(0, 10);

const partFormats = new Map<string, Intl.DateTimeFormat>();
/** The clock in a zone at a moment, read as if it were UTC. */
function wallClock(time: number, timeZone: string): Date {
  let format = partFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    partFormats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(time).map((part) => [part.type, Number(part.value)]));
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

/** Whether a text is a day that exists ("2026-02-29" isn't). */
export function isDay(value: string): boolean {
  const date = DAY.test(value) ? toDate(`${value}T00:00:00.000Z`) : null;
  return date !== null && utcDay(date) === value;
}

/** A day from the address bar, or nothing if it isn't one. */
export const dayOrNull = (value: string | null | undefined) => (value && isDay(value) ? value : null);

/** "2026-12-31": the day a stored value stands for (rule 1). Empty for no value. */
export function calendarDay(value: DateValue, timeZone: string): string {
  if (typeof value === "string" && DAY.test(value)) return value;
  const date = toDate(value);
  if (!date) return "";
  return utcDay(isStamp(date.getTime()) ? date : wallClock(date.getTime(), timeZone));
}

/** The day a moment falls on, without rule 1's exception. For real moments only. */
export const momentDay = (value: Date, timeZone: string) => utcDay(wallClock(value.getTime(), timeZone));

export const todayIn = (timeZone: string, now = new Date()) => momentDay(now, timeZone);

/** How a typed day is stored: noon UTC, the same day everywhere from UTC-11 to UTC+11. */
export const storedDay = (day: string) => new Date(`${day}T12:00:00.000Z`);

/** How the day of a moment is stored, e.g. the payment date of a card payment. */
export const storedDayOf = (moment: Date, timeZone: string) => storedDay(momentDay(moment, timeZone));

export function addDays(day: string, days: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS));
}

/**
 * The moment a clock in the zone showed `wall` ("2026-12-31" or
 * "2026-12-31T20:30"). A time that is skipped in spring moves on by the hour
 * that is skipped; one that comes twice in autumn is the first of the two.
 */
export function momentFromWallClock(wall: string, timeZone: string): Date {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/.exec(wall.trim());
  const target = match ? Date.parse(`${match[1]}T${match[2] ?? "00:00"}:${match[3] ?? "00"}.000Z`) : NaN;
  if (Number.isNaN(target)) throw new Error(`Not a date and time: "${wall}"`);
  const offset = (time: number) => wallClock(time, timeZone).getTime() - time;
  // The zone's offsets shortly before and after; they differ only around a change of the clocks.
  const before = target - offset(target - DAY_MS);
  const after = target - offset(target + DAY_MS);
  const exact = [before, after].filter((time) => wallClock(time, timeZone).getTime() === target);
  return new Date(exact.length > 0 ? Math.min(...exact) : before);
}

/** What an API accepts for a moment: an exact instant, or the organization's clock as typed. */
export const momentFromInput = (value: string, timeZone: string) =>
  /(Z|[+-]\d{2}:?\d{2})$/.test(value.trim()) && value.includes("T") ? new Date(value) : momentFromWallClock(value, timeZone);

/** Whether momentFromInput() can read a text. A day alone is not a moment. */
export function isMomentInput(value: string): boolean {
  try {
    return value.includes("T") && !Number.isNaN(momentFromInput(value, "UTC").getTime());
  } catch {
    return false;
  }
}

/** Stores the day that an API was given, as a day ("2026-12-31") or as an instant. */
export const storedDayFromInput = (value: string, timeZone: string) => storedDay(calendarDay(value, timeZone));

/**
 * The day in a spreadsheet cell or other free text ("3/15/2014", "15 March
 * 2014"), whatever zone the server runs in; an exact instant stays one.
 */
export function storedDayFromText(text: string): Date | null {
  const value = text.trim();
  if (isDay(value)) return storedDay(value);
  const date = toDate(value);
  if (!date || /^\d{4}-\d{2}-\d{2}(T.*(Z|[+-]\d{2}:?\d{2}))?$/i.test(value)) return date;
  // Text without a zone was read on this server's clock, so its day is that clock's day.
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), 12));
}

/** "Valid through" as an API gets it: a day counts until its end, an instant as it is. */
export const expiryFromInput = (value: string, timeZone: string) => (isDay(value) ? endOfDay(value, timeZone) : new Date(value));

/** The value of an <input type="datetime-local">: the organization's clock. */
export function wallClockInputValue(value: DateValue, timeZone: string): string {
  const date = toDate(value);
  return date ? wallClock(date.getTime(), timeZone).toISOString().slice(0, 16) : "";
}

const print = (date: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", options).format(date);

export function formatDate(value: DateValue, timeZone: string, fallback = NOT_RECORDED, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }): string {
  const day = calendarDay(value, timeZone);
  return day ? print(new Date(`${day}T12:00:00.000Z`), { ...options, timeZone: "UTC" }) : fallback;
}

export function formatDateTime(value: DateValue, timeZone: string, fallback = NOT_RECORDED, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }): string {
  const date = toDate(value);
  return date ? print(date, { ...options, timeZone }) : fallback;
}

/** The day of a real moment (an event's start), which may happen to fall on midnight UTC. */
export function formatMomentDate(value: DateValue, timeZone: string, fallback = NOT_RECORDED, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }): string {
  return formatDateTime(value, timeZone, fallback, options);
}

/** The last moment of a day on the organization's clock, for "valid through this day". */
export const endOfDay = (day: string, timeZone: string) => new Date(momentFromWallClock(addDays(day, 1), timeZone).getTime() - 1);

/** The same day in another year; 29 February becomes 28 February where there is none. */
export function addYears(day: string, years: number): string {
  const moved = `${String(Number(day.slice(0, 4)) + years).padStart(4, "0")}${day.slice(4)}`;
  return addDays(moved, 0) === moved ? moved : `${moved.slice(0, 4)}-02-28`;
}

/** Days from one day to another. */
export const daysBetween = (fromDay: string, toDay: string) => (Date.parse(toDay) - Date.parse(fromDay)) / DAY_MS;

/** Completed years between two days. Somebody born on 29 February turns a year older on 1 March. */
export function yearsBetween(fromDay: string, toDay: string): number {
  return Number(toDay.slice(0, 4)) - Number(fromDay.slice(0, 4)) - (toDay.slice(5) < fromDay.slice(5) ? 1 : 0);
}

/** The first and last day of a calendar year. */
export const yearDays = (year: number) => [`${year}-01-01`, `${year}-12-31`] as const;

/**
 * Database filter for a column that holds DAYS (rule 1), first and last day
 * included. Use as `where: { ...inDays("paymentDate", from, to, timeZone) }`.
 */
export function inDays<F extends string>(field: F, from: string | null | undefined, to: string | null | undefined, timeZone: string) {
  const ranges = dayRanges(from || null, to || null, timeZone);
  return ranges ? { AND: [{ OR: ranges.map((range) => ({ [field]: range }) as Record<F, Prisma.DateTimeFilter>) }] } : {};
}

export function dayRanges(from: string | null, to: string | null, timeZone: string): Prisma.DateTimeFilter[] | null {
  if (!from && !to) return null;
  // Real moments count from midnight to midnight on the organization's clock ...
  const start = from ? momentFromWallClock(from, timeZone).getTime() : -Infinity;
  const end = to ? momentFromWallClock(addDays(to, 1), timeZone).getTime() : Infinity;
  // ... and stamps by their UTC day, so the few near each edge are corrected.
  const included: number[] = [];
  const excluded: number[] = [];
  for (const edge of [from, to ? addDays(to, 1) : null]) {
    if (!edge) continue;
    for (let shift = -1; shift <= 1; shift += 1) {
      for (const stamp of STAMPS) {
        const time = Date.parse(`${addDays(edge, shift)}T00:00:00.000Z`) + stamp;
        const day = utcDay(new Date(time));
        const wanted = (!from || day >= from) && (!to || day <= to);
        const covered = time >= start && time < end;
        if (wanted && !covered) included.push(time);
        if (!wanted && covered) excluded.push(time);
      }
    }
  }
  const cuts = [...new Set(excluded)].sort((a, b) => a - b);
  const filters: Prisma.DateTimeFilter[] = [...new Set(included)].map((time) => ({ equals: new Date(time) }));
  let lower: Prisma.DateTimeFilter = start === -Infinity ? {} : { gte: new Date(start) };
  for (const cut of cuts) {
    filters.push({ ...lower, lt: new Date(cut) });
    lower = { gt: new Date(cut) };
  }
  filters.push({ ...lower, ...(end === Infinity ? {} : { lt: new Date(end) }) });
  return filters;
}

/** Database filter for a column that holds real MOMENTS (createdAt, startAt). */
export function inMoments<F extends string>(field: F, from: string | null | undefined, to: string | null | undefined, timeZone: string) {
  if (!from && !to) return {};
  return {
    [field]: {
      ...(from ? { gte: momentFromWallClock(from, timeZone) } : {}),
      ...(to ? { lt: momentFromWallClock(addDays(to, 1), timeZone) } : {}),
    },
  } as Record<F, Prisma.DateTimeFilter>;
}
