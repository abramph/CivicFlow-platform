import { csvRow } from "@/lib/csv-safety";
import { prisma } from "@/lib/prisma";
import { FinanceError } from "@/lib/finance-errors";
import { MOVE_LABEL, refundReference } from "@/lib/money-moves";
import { type GiftLine, giftLines, sumLines } from "./gift-totals";
import { ensureGivingRecordsAccessible } from "./module";
import { monthlyRunRate } from "./finance-dashboard";
import { addDays, calendarDay, momentDay, yearDays } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * CORE-GIVE-K (§52/§53) — giving reports as uniform { columns, rows }.
 * Aggregate types need contributions:summary:view; types that NAME
 * individuals additionally need contributions:individual:view (enforced at
 * the route via requiresIndividual). CSV export additionally needs
 * contributions:export and is ALWAYS audited. Rows carry only displayed
 * fields — no provider metadata, no payment-method ids (§53).
 */

export const REPORT_TYPES = [
  "summary",
  "by-fund",
  "by-program",
  "methods",
  "recurring",
  "pledge-progress",
  "failures",
  "refunds",
  "offline",
  "year-over-year",
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

/** Report types whose rows name individual contributors. */
export const INDIVIDUAL_REPORTS: ReportType[] = ["recurring", "pledge-progress", "failures", "refunds", "offline"];

export interface ReportResult {
  type: ReportType;
  columns: string[];
  rows: (string | number)[][];
}

/** Days ("2026-01-01"), the last one not included. */
interface Range {
  from: string;
  to: string;
}

function money(value: number): string {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
}

const attribution = (gift: GiftLine["gift"]) => (gift.member ? `${gift.member.firstName} ${gift.member.lastName}`.trim() : (gift.contributorName ?? "—"));

/** Each gift counts on its day, each refund on the day of the refund (money-moves.ts). */
const GROUPS: Record<"summary" | "by-fund" | "by-program" | "methods", [string, (line: GiftLine) => string]> = {
  summary: ["Month", (line) => line.day.slice(0, 7)],
  "by-fund": ["Fund", ({ gift }) => gift.fund?.name ?? "(no fund)"],
  "by-program": ["Program", ({ gift }) => gift.contributionProgram?.name ?? "(no program)"],
  methods: ["Method", ({ gift }) => gift.paymentMethod ?? "(unknown)"],
};

export async function runGivingReport(
  organizationId: string,
  type: ReportType,
  range: Range,
  options: { fundId?: string | null } = {}
): Promise<ReportResult> {
  await ensureGivingRecordsAccessible(organizationId);
  const timeZone = await getOrganizationTimeZone(organizationId);
  const days = { from: range.from, to: addDays(range.to, -1) };
  const giftWhere = { organizationId, ...(options.fundId ? { fundId: options.fundId } : {}) };

  switch (type) {
    case "summary":
    case "by-fund":
    case "by-program":
    case "methods": {
      const [heading, keyOf] = GROUPS[type];
      const groups = new Map<string, { cents: number; count: number }>();
      for (const line of await giftLines(giftWhere, { ...days, timeZone })) {
        const group = groups.get(keyOf(line)) ?? { cents: 0, count: 0 };
        groups.set(keyOf(line), { cents: group.cents + line.cents, count: group.count + (line.move ? 0 : 1) });
      }
      const rows = [...groups].sort(type === "summary" ? ([a], [b]) => a.localeCompare(b) : (a, b) => b[1].cents - a[1].cents);
      return { type, columns: [heading, "Contributions", "Net amount"], rows: rows.map(([key, group]) => [key, group.count, money(group.cents / 100)]) };
    }
    case "recurring": {
      const schedules = await prisma.recurringContributionSchedule.findMany({
        where: { organizationId, status: { in: ["ACTIVE", "PAUSED", "PAYMENT_FAILED", "PAYMENT_ACTION_REQUIRED"] } },
        include: { fund: { select: { name: true } }, contributorUser: { select: { displayName: true, email: true } } },
        orderBy: { createdAt: "desc" },
        take: 500,
      });
      return {
        type,
        columns: ["Contributor", "Fund", "Amount", "Frequency", "Monthly run rate", "Status", "Next contribution"],
        rows: schedules.map((schedule) => [
          schedule.contributorUser.displayName || schedule.contributorUser.email || "—",
          schedule.fund.name,
          money(Number(schedule.amount)),
          schedule.frequency,
          money(monthlyRunRate(Number(schedule.amount), schedule.frequency)),
          schedule.status,
          schedule.nextContributionDate ? momentDay(schedule.nextContributionDate, timeZone) : "—",
        ]),
      };
    }
    case "pledge-progress": {
      const { listPledges } = await import("./pledges");
      const pledges = await listPledges(organizationId);
      return {
        type,
        columns: ["Contributor", "Fund", "Campaign", "Pledged", "Contributed", "Remaining toward pledge", "Status"],
        rows: pledges.map((pledge) => [
          pledge.contributor ?? "—",
          pledge.fundName,
          pledge.campaignName ?? "—",
          money(pledge.pledged),
          money(pledge.contributed),
          money(Math.max(0, pledge.pledged - pledge.contributed)),
          pledge.status,
        ]),
      };
    }
    case "failures": {
      const schedules = await prisma.recurringContributionSchedule.findMany({
        where: { organizationId, status: { in: ["PAYMENT_FAILED", "PAYMENT_ACTION_REQUIRED"] } },
        include: { fund: { select: { name: true } }, contributorUser: { select: { displayName: true, email: true } } },
        orderBy: { updatedAt: "desc" },
        take: 500,
      });
      return {
        type,
        columns: ["Contributor", "Fund", "Amount", "Status", "Last update"],
        rows: schedules.map((schedule) => [
          schedule.contributorUser.displayName || schedule.contributorUser.email || "—",
          schedule.fund.name,
          money(Number(schedule.amount)),
          schedule.status,
          momentDay(schedule.updatedAt, timeZone),
        ]),
      };
    }
    case "refunds": {
      const lines = (await giftLines(giftWhere, { ...days, timeZone })).filter((line) => line.move).slice(0, 500);
      return {
        type,
        columns: ["Number", "Date refunded", "Type", "Attribution", "Fund", "Date given", "Original", "Refunded", "Reason", "Refund reference"],
        rows: lines.map(({ gift, day, cents, move }) => [
          gift.contributionNumber ?? "—",
          day,
          move ? MOVE_LABEL[move.kind] : "",
          attribution(gift),
          gift.fund?.name ?? "—",
          calendarDay(gift.contributionDate, timeZone),
          money(Number(gift.amount)),
          money(-cents / 100),
          gift.refundReason ?? "—",
          refundReference(move),
        ]),
      };
    }
    case "offline": {
      const lines = (await giftLines({ ...giftWhere, source: { in: ["MANUAL", "IMPORT"] } }, { ...days, timeZone })).slice(0, 500);
      return {
        type,
        columns: ["Number", "Date", "Type", "Attribution", "Fund", "Method", "Amount"],
        rows: lines.map(({ gift, day, cents, move }) => [
          gift.contributionNumber ?? "—",
          day,
          move ? MOVE_LABEL[move.kind] : "Gift",
          gift.anonymityMode === "PUBLICLY_ANONYMOUS" ? "(anonymous)" : attribution(gift),
          gift.fund?.name ?? "—",
          gift.paymentMethod ?? "—",
          money(cents / 100),
        ]),
      };
    }
    case "year-over-year": {
      const [firstYear, toYear] = [range.from, range.to].map((day) => Number(day.slice(0, 4)));
      const thisYear = toYear - 1 >= firstYear ? toYear : firstYear;
      const rows: (string | number)[][] = [];
      for (const year of [thisYear - 2, thisYear - 1, thisYear]) {
        const [from, to] = yearDays(year);
        const lines = await giftLines(giftWhere, { from, to, timeZone });
        rows.push([String(year), lines.filter((line) => !line.move).length, money(sumLines(lines) / 100)]);
      }
      return { type, columns: ["Year", "Contributions", "Net amount"], rows };
    }
    default:
      throw new FinanceError("Unknown report type.");
  }
}

/** §53 — CSV of exactly the displayed columns, nothing else. */
export function reportToCsv(report: ReportResult): string {
  return [report.columns, ...report.rows].map(csvRow).join("\n");
}
