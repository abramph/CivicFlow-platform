import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Dates that depend on the clock of the server or browser once showed the wrong
 * day, the wrong time and the wrong year. Use lib/calendar-dates.ts (days:
 * formatDate, calendarDay, todayIn, inDays; moments: formatDateTime,
 * formatMomentDate, momentFromInput, inMoments) with the organization's zone.
 */
const RULES: [string, RegExp][] = [
  ["prints on this computer's clock", /\.toLocale(Date|Time)String\(/],
  ["prints on this computer's clock", /(At|Date|date|now|Day|Deadline|when|new Date\([^()]*\))\)?[!?]?\.toLocaleString\(/],
  ["prints on this computer's clock", /\.toLocaleString\([^)]*\b(month|day|hour|dateStyle|timeStyle|weekday|timeZone)\b/],
  ["formats a date itself", /Intl\.DateTimeFormat\(/],
  ["reads this computer's clock", /\.get(FullYear|Month|Date|Day|Hours|Minutes)\(\)/],
  ["counts on this computer's clock", /\.set(FullYear|Month|Date|Hours|Minutes)\([^)\n]*(\.get|\b0, ?0|\b1\)|\b23)/],
  ["builds a time without a zone", /T\d\d:\d\d(:\d\d(\.\d+)?)?[`"']/],
  ["takes the UTC day of a moment", /\.toISOString\(\)\.(slice|substring|split)\(/],
  ["builds a day on this computer's clock", /new Date\([^()]*(\(\)[^()]*)*, ?[^()]*(\(\)[^()]*)*, ?1\)/],
];

/** Every exception, with its reason. An entry that is no longer needed fails the test. */
const ALLOWED: Record<string, string> = {
  "src/lib/calendar-dates.ts": "the one place that calculates",
  "src/lib/formatting.ts": "formatDateTimeInZone, always with a zone",
  "src/lib/billing/notices.ts": "prints the zone's name too; always with a zone",
  "src/lib/labs/pta/volunteer-hours/timezone.ts": "that feature's own calculation in the period's zone",
  "src/lib/whatsapp/quiet-hours.ts": "the hour in a given zone",
  "src/lib/dues-accrual.ts": "calculates whole days in UTC",
  "src/lib/storage.ts": "a folder name",
  "src/lib/support-assistant/usage-limiter.ts": "a limit that is counted per UTC day",
  "src/lib/imports/spreadsheet-parser.ts": "spreadsheet cells are read as UTC",
  "src/lib/imports/duplicate-matching.ts": "compares two stored days",
};

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

function findings(text: string): string[] {
  return text.split("\n").flatMap((line, index) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return [];
    const rule = RULES.find(([, pattern]) => pattern.test(line));
    return rule ? [`${index + 1} ${rule[0]}: ${line.trim().slice(0, 120)}`] : [];
  });
}

describe("dates never depend on the clock of the server or browser", () => {
  const root = process.cwd();
  const found = new Map(sources(path.join(root, "src")).map((file) => [path.relative(root, file).split(path.sep).join("/"), findings(readFileSync(file, "utf8"))]));

  it("finds what it looks for", () => {
    const bad = [
      "row.date.toLocaleDateString()",
      'startAt.toLocaleString("en-US")',
      'new Date(x).toLocaleString("en-US", { month: "short" })',
      "new Intl.DateTimeFormat(undefined, options)",
      "const year = new Date().getFullYear();",
      "start.setHours(0, 0, 0, 0)",
      "next.setDate(next.getDate() + 30)",
      "new Date(`${day}T00:00:00`)",
      "new Date().toISOString().slice(0, 10)",
      "new Date(now.getFullYear(), now.getMonth(), 1)",
    ];
    for (const line of bad) expect(findings(line), line).toHaveLength(1);
    for (const line of ["amount.toLocaleString()", "new Date(`${day}T12:00:00.000Z`)", "setHours(event.target.value)", "date.getUTCFullYear()"]) expect(findings(line), line).toEqual([]);
  });

  it("has no new place that does", () => {
    const problems = [...found].filter(([file]) => !(file in ALLOWED)).flatMap(([file, lines]) => lines.map((line) => `${file}:${line}`));
    expect(problems).toEqual([]);
  });

  it("has no exception that isn't needed any more", () => {
    expect(Object.keys(ALLOWED).filter((file) => !found.get(file)?.length)).toEqual([]);
  });
});
