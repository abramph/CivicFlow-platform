import type { Prisma } from "@prisma/client";
import { addDays, calendarDay, DEFAULT_TIME_ZONE, inDays, inMoments, isDay, todayIn, yearDays } from "@/lib/calendar-dates";
import { duesPaymentMoneySelect, keptCents, owedCents, sumKeptDues, toCents } from "@/lib/dues-money";
import { buyoutIncomeCents, duesLines, receivedDuesCents, spentCents } from "@/lib/income";
import { giftLines, sumLines } from "@/lib/giving/gift-totals";
import { MOVE_LABEL, refundReference } from "@/lib/money-moves";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { sumOutstandingDuesCents } from "@/lib/dues-outstanding";
import { disputeShown, giftMoneySelect, sumNetGifts } from "@/lib/giving/net-gift";
import { prisma } from "@/lib/prisma";
import { buildMemberWhere, calculateAge, calculateMemberOutstandingDues, memberExportInclude, parseMemberFilters } from "@/lib/member-filters";
import { formatCurrency, formatDate, formatDateTime, formatEnumLabel, formatMomentDate, formatPersonName } from "@/lib/formatting";
import { getVerticalTerminology } from "@/lib/vertical-terminology";

const DISPUTE_LABELS = { none: "", open: "Open", lost: "Lost" };

export const reportTypeOptions = [
  { value: "GENERAL_FINANCIAL", label: "General financial report" },
  { value: "CONTRIBUTIONS", label: "Contributions report" },
  { value: "CAMPAIGNS", label: "Campaign report" },
  { value: "EVENTS", label: "Event report" },
  { value: "MONTHLY_DUES_COLLECTION", label: "Monthly dues collection" },
  { value: "DUES_PAYMENT_DETAIL", label: "Dues payment detail" },
  { value: "OUTSTANDING_DUES", label: "Outstanding dues" },
  { value: "DUES_CURRENT_MEMBERS", label: "Members current on dues" },
  { value: "FULL_YEAR_DUES_PAID", label: "Members with full year dues paid" },
  { value: "DELINQUENT_MEMBERS", label: "Delinquent members" },
  { value: "CAMPAIGN_PAYERS", label: "Campaign / event payer report" },
  { value: "EXPENDITURES", label: "Expenditures" },
  { value: "ATTENDANCE", label: "Attendance" },
  { value: "MEETING_ATTENDANCE", label: "Meeting attendance" },
  { value: "COMMUNICATIONS", label: "Communications" },
  { value: "PAYMENT_RECONCILIATION", label: "Payment reconciliation" },
  { value: "MEMBER_LOCATION", label: "Member demographic/location reports" },
  { value: "MEMBER_DEMOGRAPHICS", label: "Member demographics" },
  { value: "ACTIVE_MEMBER_ROSTER", label: "Active member roster" },
  { value: "DELINQUENT_MEMBER_ROSTER", label: "Delinquent member roster" },
  { value: "INACTIVE_MEMBER_ROSTER", label: "Inactive member roster" },
  { value: "TERMINATED_MEMBER_ROSTER", label: "Terminated member roster" },
] as const;

/** Which `OrgMember.membershipStatus` values fall under each roster bucket.
 * "Delinquent" isn't a membershipStatus value -- it's active + isDelinquent.
 * "Inactive" intentionally groups every status that isn't active, delinquent,
 * or terminated (see docs/member-lifecycle-termination.md's roster-bucket
 * table) -- a roster consumer cares about that three-way split more than the
 * five-way one, which stays visible per-row via the Status column. */
type RosterReportType = "ACTIVE_MEMBER_ROSTER" | "DELINQUENT_MEMBER_ROSTER" | "INACTIVE_MEMBER_ROSTER" | "TERMINATED_MEMBER_ROSTER";
const ROSTER_LABELS: Record<RosterReportType, string> = {
  ACTIVE_MEMBER_ROSTER: "Active",
  DELINQUENT_MEMBER_ROSTER: "Delinquent",
  INACTIVE_MEMBER_ROSTER: "Inactive",
  TERMINATED_MEMBER_ROSTER: "Terminated",
};

export type ReportType = (typeof reportTypeOptions)[number]["value"];
export type ReportCell = string | number | boolean | null;
export type ReportRow = Record<string, ReportCell>;
export type ReportSummaryItem = { label: string; value: string | number };

export type ReportChartItem = { label: string; amount: number };

export type ReportData = {
  title: string;
  columns: string[];
  /** Narrower column set for the PDF export only (CSV/XLSX always use `columns`). */
  pdfColumns?: string[];
  rows: ReportRow[];
  summary: ReportSummaryItem[];
  /** Simple magnitude-comparison data drawn as a bar chart in the PDF export, when present. */
  chartData?: ReportChartItem[];
  metadata: {
    reportType: ReportType;
    generatedAt: string;
    startDate: string | null;
    endDate: string | null;
    /** The organization's, for the time the report was generated. */
    timeZone: string;
    filters: Record<string, unknown>;
  };
};

export type BuildReportInput = {
  organizationId: string;
  reportType: ReportType;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  filters?: Record<string, unknown>;
  /** Fewer rows, e.g. for a preview. The totals are always those of the whole report. */
  limit?: number;
  timeZone?: string;
};

export const MAX_REPORT_ROWS = 5000;

export function isReportType(value: string | null | undefined): value is ReportType {
  return reportTypeOptions.some((option) => option.value === value);
}

export function reportTitle(reportType: ReportType) {
  return reportTypeOptions.find((option) => option.value === reportType)?.label ?? formatEnumLabel(reportType);
}

/** A report's range is two days on the organization's calendar, both included. */
export function parseReportDate(value: string | Date | null | undefined) {
  return calendarDay(value, "UTC") || null;
}

export function validateReportDateRange(startDate?: string | Date | null, endDate?: string | Date | null) {
  const start = parseReportDate(startDate);
  const end = parseReportDate(endDate);
  if ((startDate && !(start && isDay(start))) || (endDate && !(end && isDay(end)))) return { error: "Enter a valid date." };
  if (start && end && start > end) return { error: "Start date must be before end date." };
  return { start, end };
}

/** "Jan 1, 2026 - Dec 31, 2026", the same on every kind of export. */
export function reportRangeText({ metadata }: Pick<ReportData, "metadata">): string {
  const day = (value: string) => formatDate(value, metadata.timeZone);
  if (metadata.startDate && metadata.endDate) return `${day(metadata.startDate)} - ${day(metadata.endDate)}`;
  if (metadata.startDate) return `From ${day(metadata.startDate)}`;
  return metadata.endDate ? `Until ${day(metadata.endDate)}` : "All dates";
}

function money(value: unknown) {
  return formatCurrency(Number(value ?? 0));
}

function total(rows: Array<{ amount?: unknown }>) {
  return rows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
}

function filterValue(filters: Record<string, unknown> | undefined, key: string) {
  const value = filters?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function fullName(member: { firstName: string; lastName: string; preferredName?: string | null } | null | undefined) {
  return member ? formatPersonName(member) : "";
}

function baseReport(
  input: BuildReportInput,
  columns: string[],
  rows: ReportRow[],
  summary: ReportSummaryItem[],
  extra?: { pdfColumns?: string[]; chartData?: ReportChartItem[]; title?: string }
): ReportData {
  return {
    title: extra?.title ?? reportTitle(input.reportType),
    columns,
    ...(extra?.pdfColumns ? { pdfColumns: extra.pdfColumns } : {}),
    rows,
    summary,
    ...(extra?.chartData ? { chartData: extra.chartData } : {}),
    metadata: {
      reportType: input.reportType,
      generatedAt: new Date().toISOString(),
      startDate: parseReportDate(input.startDate),
      endDate: parseReportDate(input.endDate),
      timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
      filters: input.filters ?? {},
    },
  };
}

export async function buildReport(input: BuildReportInput): Promise<ReportData> {
  const report = await buildWholeReport({ ...input, timeZone: await getOrganizationTimeZone(input.organizationId) });
  if (report.rows.length >= MAX_REPORT_ROWS) {
    report.summary.push({ label: "Not everything is included", value: `only ${MAX_REPORT_ROWS.toLocaleString("en-US")} rows; choose a shorter date range` });
  }
  return input.limit && input.limit < report.rows.length ? { ...report, rows: report.rows.slice(0, Math.max(1, input.limit)) } : report;
}

async function buildWholeReport(input: BuildReportInput & { timeZone: string }): Promise<ReportData> {
  const dateValidation = validateReportDateRange(input.startDate, input.endDate);
  if (dateValidation.error) throw new Error(dateValidation.error);
  const start = dateValidation.start ?? null;
  const end = dateValidation.end ?? null;
  const organizationId = input.organizationId;
  const take = MAX_REPORT_ROWS;
  const { timeZone } = input;
  const days = <F extends string>(field: F) => inDays(field, start, end, timeZone);
  const moments = <F extends string>(field: F) => inMoments(field, start, end, timeZone);
  const range = { from: start, to: end, timeZone };
  const date = (value: Date | string | null | undefined, fallback?: string) => formatDate(value, timeZone, fallback);
  const memberId = filterValue(input.filters, "memberId");
  const categoryId = filterValue(input.filters, "categoryId");
  const campaignId = filterValue(input.filters, "campaignId");
  const eventId = filterValue(input.filters, "eventId");
  const meetingId = filterValue(input.filters, "meetingId");
  const status = filterValue(input.filters, "status");

  switch (input.reportType) {
    case "GENERAL_FINANCIAL": {
      // Dues and buyouts belong to no campaign or event, and buyouts to a household, not a member.
      const chosen = campaignId || eventId;
      const [contributions, duesCents, buyoutCents, expenditureCents, outstandingCharges, eventsInPeriod, activeCampaigns] = await Promise.all([
        giftLines({ organizationId, ...(memberId ? { memberId } : {}), ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}) }, range),
        chosen ? 0 : receivedDuesCents({ organizationId, ...(memberId ? { memberId } : {}) }, range),
        chosen || memberId ? 0 : buyoutIncomeCents(organizationId, { from: start, to: end, timeZone }),
        spentCents({ organizationId, ...days("date"), ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}) }),
        prisma.duesCharge.findMany({ where: { organizationId, status: { in: ["PENDING", "PARTIAL"] }, ...(memberId ? { memberId } : {}) }, include: { adjustments: { select: { amount: true } } } }),
        prisma.event.count({ where: { organizationId, ...moments("startAt") } }),
        prisma.campaign.count({
          where: {
            organizationId,
            // Campaigns overlapping the period (open-ended start/end treated as unbounded),
            // same semantics as the desktop app's "active campaigns" report section.
            ...(start || end
              ? {
                  AND: [
                    { OR: [{ startDate: null }, ...(end ? [inDays("startDate", null, end, timeZone)] : [])] },
                    { OR: [{ endDate: null }, ...(start ? [inDays("endDate", start, null, timeZone)] : [])] },
                  ],
                }
              : { status: "active" }),
          },
        }),
      ]);
      // `Contribution.source` is a channel (member profile / campaign page / etc.),
      // not an income category — bucket by which relation is set instead, same
      // split desktop's org financial report uses (dues / donations / campaign / event).
      const campaignContributions = contributions.filter(({ gift }) => gift.campaignId);
      const eventContributions = contributions.filter(({ gift }) => !gift.campaignId && gift.eventId);
      const generalDonations = contributions.filter(({ gift }) => !gift.campaignId && !gift.eventId);
      const contributionTotal = sumLines(contributions) / 100;
      const campaignContributionTotal = sumLines(campaignContributions) / 100;
      const eventContributionTotal = sumLines(eventContributions) / 100;
      const donationTotal = sumLines(generalDonations) / 100;
      const duesTotal = duesCents / 100;
      const buyoutTotal = buyoutCents / 100;
      const expenditureTotal = expenditureCents / 100;
      const incomeTotal = (toCents(contributionTotal) + duesCents + buyoutCents) / 100;
      const outstandingTotal = sumOutstandingDuesCents(outstandingCharges) / 100;
      return baseReport(
        input,
        ["Metric", "Amount"],
        [
          { Metric: "Total income", Amount: money(incomeTotal) },
          { Metric: "Dues collected", Amount: money(duesTotal) },
          { Metric: "Donations", Amount: money(donationTotal) },
          { Metric: "Campaign contributions", Amount: money(campaignContributionTotal) },
          { Metric: "Event revenue", Amount: money(eventContributionTotal) },
          { Metric: "Volunteer buyouts", Amount: money(buyoutTotal) },
          { Metric: "Expenditures", Amount: money(expenditureTotal) },
          { Metric: "Net cash activity", Amount: money(incomeTotal - expenditureTotal) },
          { Metric: "Outstanding dues (as of today)", Amount: money(outstandingTotal) },
          { Metric: "Events in period", Amount: eventsInPeriod },
          { Metric: "Active campaigns", Amount: activeCampaigns },
        ],
        [
          { label: "Total income", value: money(incomeTotal) },
          { label: "Dues collected", value: money(duesTotal) },
          { label: "Expenditures", value: money(expenditureTotal) },
          { label: "Outstanding dues", value: money(outstandingTotal) },
          { label: "Events in period", value: eventsInPeriod },
          { label: "Active campaigns", value: activeCampaigns },
        ],
        {
          chartData: [
            { label: "Dues", amount: duesTotal },
            { label: "Donations", amount: donationTotal },
            { label: "Campaign Contributions", amount: campaignContributionTotal },
            { label: "Event Revenue", amount: eventContributionTotal },
            { label: "Volunteer Buyouts", amount: buyoutTotal },
          ],
        }
      );
    }
    case "CONTRIBUTIONS": {
      const lines = await giftLines({ organizationId, ...(memberId ? { memberId } : {}), ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}) }, range);
      return baseReport(
        input,
        ["Date", "Type", "Member", "Amount", "Payment Method", "Campaign", "Event", "Source", "Receipt Requested", "Dispute", "Original Payment Date", "Refund Reference"],
        lines.slice(0, take).map(({ gift, day, cents, move }) => ({
          Date: date(day),
          Type: move ? MOVE_LABEL[move.kind] : "Contribution",
          Member: fullName(gift.member),
          Amount: money(cents / 100),
          "Payment Method": formatEnumLabel(gift.paymentMethod),
          Campaign: gift.campaign?.name ?? "",
          Event: gift.event?.title ?? "",
          Source: formatEnumLabel(gift.source),
          "Receipt Requested": move ? "" : gift.receiptRequested ? "Yes" : "No",
          Dispute: move ? "" : DISPUTE_LABELS[disputeShown(gift.providerDisputeStatus) ?? "none"],
          "Original Payment Date": move ? date(gift.contributionDate) : "",
          "Refund Reference": refundReference(move),
        })),
        [
          { label: "Total contributions", value: money(sumLines(lines) / 100) },
          { label: "Received", value: money(sumLines(lines.filter((line) => !line.move)) / 100) },
          { label: "Refunds and lost disputes", value: money(sumLines(lines.filter((line) => line.move)) / 100) },
          { label: "Rows", value: lines.length },
        ],
        { pdfColumns: ["Date", "Type", "Member", "Amount", "Payment Method", "Campaign", "Event", "Dispute", "Original Payment Date"] }
      );
    }
    case "CAMPAIGNS": {
      const rows = await prisma.campaign.findMany({
        where: { organizationId, ...(campaignId ? { id: campaignId } : {}), ...(status ? { status } : {}), ...(start || end ? { OR: [days("startDate"), days("endDate"), moments("createdAt")] } : {}) },
        include: { contributions: { where: { voidedAt: null }, select: giftMoneySelect } },
        orderBy: { createdAt: "desc" },
        take,
      });
      return baseReport(
        input,
        ["Campaign", "Status", "Goal", "Raised", "Start", "End", "Contribution Count"],
        rows.map((row) => ({ Campaign: row.name, Status: row.status, Goal: money(row.goal), Raised: money(sumNetGifts(row.contributions)), Start: date(row.startDate), End: date(row.endDate), "Contribution Count": row.contributions.length })),
        [{ label: "Campaigns", value: rows.length }, { label: "Raised", value: money(rows.reduce((sum, row) => sum + sumNetGifts(row.contributions), 0)) }]
      );
    }
    case "EVENTS": {
      const rows = await prisma.event.findMany({
        where: { organizationId, ...(eventId ? { id: eventId } : {}), ...(status ? { status } : {}), ...(start || end ? { OR: [moments("startAt"), moments("createdAt")] } : {}) },
        include: { contributions: { where: { voidedAt: null }, select: giftMoneySelect }, attendanceRecords: { select: { id: true } } },
        orderBy: { startAt: "desc" },
        take,
      });
      return baseReport(
        input,
        ["Event", "Status", "Start", "Location", "Contributions", "Attendance Records"],
        rows.map((row) => ({ Event: row.title, Status: row.status, Start: formatDateTime(row.startAt, timeZone), Location: row.location ?? "", Contributions: money(sumNetGifts(row.contributions)), "Attendance Records": row.attendanceRecords.length })),
        [{ label: "Events", value: rows.length }]
      );
    }
    case "MONTHLY_DUES_COLLECTION": {
      const lines = await duesLines({ organizationId, ...(memberId ? { memberId } : {}) }, range);
      const months = new Map<string, { count: number; received: number; returned: number }>();
      for (const { day, cents, move } of lines) {
        const month = months.get(day.slice(0, 7)) ?? { count: 0, received: 0, returned: 0 };
        months.set(day.slice(0, 7), move ? { ...month, returned: month.returned - cents } : { ...month, count: month.count + 1, received: month.received + cents });
      }
      return baseReport(
        input,
        ["Month", "Payments", "Received", "Refunded or Reversed", "Dues Collected"],
        [...months].sort(([a], [b]) => b.localeCompare(a)).map(([key, month]) => ({
          Month: formatDate(`${key}-01`, timeZone, "", { month: "long", year: "numeric" }),
          Payments: month.count,
          Received: money(month.received / 100),
          "Refunded or Reversed": money(month.returned / 100),
          "Dues Collected": money((month.received - month.returned) / 100),
        })),
        [{ label: "Dues collected", value: money(sumLines(lines) / 100) }, { label: "Payments", value: lines.filter((line) => !line.move).length }]
      );
    }
    case "OUTSTANDING_DUES": {
      const rows = await prisma.duesCharge.findMany({
        where: { organizationId, status: status ? (status as never) : { in: ["PENDING", "PARTIAL"] }, ...days("dueDate"), ...(memberId ? { memberId } : {}) },
        include: { member: true, duesAccount: true, adjustments: { select: { amount: true } } },
        orderBy: { dueDate: "asc" },
        take,
      });
      const mapped = rows.map((row) => {
        const adjustments = row.adjustments.reduce((sum, adjustment) => sum + Number(adjustment.amount), 0);
        const outstanding = owedCents(row) / 100;
        return { "Due Date": date(row.dueDate), Member: fullName(row.member), Account: row.duesAccount.name, Status: row.status, "Amount Due": money(row.amountDue), Paid: money(row.amountPaid), Adjustments: money(adjustments), Outstanding: money(outstanding) };
      });
      return baseReport(input, ["Due Date", "Member", "Account", "Status", "Amount Due", "Paid", "Adjustments", "Outstanding"], mapped, [{ label: "Outstanding total", value: money(sumOutstandingDuesCents(rows) / 100) }, { label: "Open charges", value: rows.length }]);
    }
    case "DELINQUENT_MEMBERS":
    case "MEMBER_LOCATION":
    case "MEMBER_DEMOGRAPHICS": {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(input.filters ?? {})) {
        if (typeof value === "string" && value) searchParams.set(key, value);
      }
      const where: Prisma.OrgMemberWhereInput = {
        ...buildMemberWhere(organizationId, parseMemberFilters(searchParams), timeZone),
        ...(input.reportType === "DELINQUENT_MEMBERS" ? { isDelinquent: true } : {}),
      };
      const rows = await prisma.orgMember.findMany({ where, include: memberExportInclude, orderBy: [{ lastName: "asc" }, { firstName: "asc" }], take });
      const columns = ["Name", "Status", "Category", "Age", "Gender", "Email", "Phone", "City", "State", "ZIP", "County", "Country", "Join Date", "Delinquent", "Outstanding Dues"];
      return baseReport(
        input,
        columns,
        rows.map((row) => ({ Name: fullName(row), Status: formatEnumLabel(row.membershipStatus), Category: row.membershipCategory?.name ?? "", Age: calculateAge(row.dateOfBirth, timeZone), Gender: row.gender ?? "", Email: row.email ?? "", Phone: row.phone ?? "", City: row.city ?? "", State: row.state ?? "", ZIP: row.zipCode ?? "", County: row.county ?? "", Country: row.country ?? "", "Join Date": date(row.joinDate), Delinquent: row.isDelinquent ? "Yes" : "No", "Outstanding Dues": money(calculateMemberOutstandingDues(row)) })),
        [{ label: "Members", value: rows.length }, { label: "Delinquent", value: rows.filter((row) => row.isDelinquent).length }],
        // Delinquent Members is a "who owes what" report — the PDF only needs
        // Name + Outstanding Dues; CSV/XLSX keep the full contact/demographic set.
        input.reportType === "DELINQUENT_MEMBERS" ? { pdfColumns: ["Name", "Outstanding Dues"] } : undefined
      );
    }
    case "ACTIVE_MEMBER_ROSTER":
    case "DELINQUENT_MEMBER_ROSTER":
    case "INACTIVE_MEMBER_ROSTER":
    case "TERMINATED_MEMBER_ROSTER": {
      const rosterType = input.reportType;
      const organization = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { primaryVertical: true } });
      const terminology = getVerticalTerminology(organization.primaryVertical);
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(input.filters ?? {})) {
        if (typeof value === "string" && value) searchParams.set(key, value);
      }
      // The roster's own status bucket always wins over any caller-supplied
      // membershipStatus/delinquency filter -- spread after buildMemberWhere()
      // so e.g. a stray ?membershipStatus=terminated on the Active roster URL
      // can never leak terminated members under an "Active" title, and a
      // stray ?delinquency=... can't narrow Inactive/Terminated below what
      // their own roster count card shows (isDelinquent: undefined clears
      // whatever buildMemberWhere() may have set, same "assign undefined to
      // omit this filter" idiom used throughout this codebase's Prisma writes).
      const where: Prisma.OrgMemberWhereInput = {
        ...buildMemberWhere(organizationId, parseMemberFilters(searchParams), timeZone),
        ...(rosterType === "ACTIVE_MEMBER_ROSTER" ? { membershipStatus: "active", isDelinquent: false } : {}),
        ...(rosterType === "DELINQUENT_MEMBER_ROSTER" ? { membershipStatus: "active", isDelinquent: true } : {}),
        ...(rosterType === "INACTIVE_MEMBER_ROSTER" ? { membershipStatus: { in: ["inactive", "deactivated", "suspended", "pending", "retired"] }, isDelinquent: undefined } : {}),
        ...(rosterType === "TERMINATED_MEMBER_ROSTER" ? { membershipStatus: "terminated", isDelinquent: undefined } : {}),
      };
      const rows = await prisma.orgMember.findMany({ where, include: memberExportInclude, orderBy: [{ lastName: "asc" }, { firstName: "asc" }], take });
      // Reason/effective-date are only meaningful (and only populated) for
      // Inactive/Terminated -- statusChangeReason is the member-facing reason
      // text (never the staff-only internal note, which lives only in
      // MemberTimelineEvent and is never surfaced in any report).
      const includeStatusDetail = rosterType === "INACTIVE_MEMBER_ROSTER" || rosterType === "TERMINATED_MEMBER_ROSTER";
      const columns = [
        "Name",
        "Status",
        ...(includeStatusDetail ? ["Status Reason", "Status Changed"] : []),
        "Category",
        "Age",
        "Gender",
        "Email",
        "Phone",
        "City",
        "State",
        "ZIP",
        "County",
        "Country",
        "Join Date",
        ...(rosterType === "DELINQUENT_MEMBER_ROSTER" ? ["Outstanding Dues"] : []),
      ];
      return baseReport(
        input,
        columns,
        rows.map((row) => ({
          Name: fullName(row),
          Status: formatEnumLabel(row.membershipStatus),
          ...(includeStatusDetail ? { "Status Reason": row.statusChangeReason ?? "", "Status Changed": row.statusChangedAt ? formatMomentDate(row.statusChangedAt, timeZone) : "" } : {}),
          Category: row.membershipCategory?.name ?? "",
          Age: calculateAge(row.dateOfBirth, timeZone),
          Gender: row.gender ?? "",
          Email: row.email ?? "",
          Phone: row.phone ?? "",
          City: row.city ?? "",
          State: row.state ?? "",
          ZIP: row.zipCode ?? "",
          County: row.county ?? "",
          Country: row.country ?? "",
          "Join Date": date(row.joinDate),
          ...(rosterType === "DELINQUENT_MEMBER_ROSTER" ? { "Outstanding Dues": money(calculateMemberOutstandingDues(row)) } : {}),
        })),
        [{ label: terminology.memberPlural, value: rows.length }],
        { title: `${ROSTER_LABELS[rosterType]} ${terminology.memberPlural} Roster` }
      );
    }
    case "EXPENDITURES": {
      const rows = await prisma.expenditure.findMany({ where: { organizationId, voidedAt: null, ...days("date"), ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}) }, include: { categoryRef: true, paymentMethodConfig: true, campaign: true, event: true }, orderBy: { date: "desc" }, take });
      return baseReport(input, ["Date", "Vendor/Payee", "Amount", "Category", "Payment Method", "Campaign", "Event", "Reference", "Description"], rows.map((row) => ({ Date: date(row.date), "Vendor/Payee": row.vendor ?? "", Amount: money(row.amount), Category: row.categoryRef?.name ?? row.category ?? "", "Payment Method": row.paymentMethodConfig?.label ?? row.paymentMethod ?? "", Campaign: row.campaign?.name ?? "", Event: row.event?.title ?? "", Reference: row.reference ?? "", Description: row.description })), [{ label: "Expenditure total", value: money(total(rows)) }, { label: "Rows", value: rows.length }]);
    }
    case "ATTENDANCE":
    case "MEETING_ATTENDANCE": {
      const rows = await prisma.attendanceRecord.findMany({ where: { organizationId, ...(input.reportType === "MEETING_ATTENDANCE" ? { meetingId: meetingId || { not: null } } : meetingId ? { meetingId } : {}), ...(eventId ? { eventId } : {}), ...(memberId ? { memberId } : {}), ...(status ? { attendanceStatus: status as never } : {}), ...moments("meetingDate") }, include: { member: true, event: true, meeting: true }, orderBy: { meetingDate: "desc" }, take });
      return baseReport(input, ["Date", "Member", "Status", "Meeting", "Event", "Check In", "Check Out", "Notes"], rows.map((row) => ({ Date: formatMomentDate(row.meetingDate, timeZone), Member: fullName(row.member), Status: formatEnumLabel(row.attendanceStatus), Meeting: row.meeting?.title ?? row.meetingTitle ?? "", Event: row.event?.title ?? "", "Check In": formatDateTime(row.checkInTime, timeZone, ""), "Check Out": formatDateTime(row.checkOutTime, timeZone, ""), Notes: row.notes ?? "" })), [{ label: "Attendance records", value: rows.length }, { label: "Present or virtual", value: rows.filter((row) => ["PRESENT", "VIRTUAL"].includes(row.attendanceStatus)).length }]);
    }
    case "COMMUNICATIONS": {
      const rows = await prisma.communicationLog.findMany({ where: { organizationId, ...moments("communicationDate"), ...(memberId ? { memberId } : {}), ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}), ...(status ? { communicationType: status as never } : {}) }, include: { member: true, campaign: true, event: true }, orderBy: { communicationDate: "desc" }, take });
      return baseReport(input, ["Date", "Member", "Type", "Direction", "Subject", "Outcome", "Follow Up", "Campaign", "Event"], rows.map((row) => ({ Date: formatDateTime(row.communicationDate, timeZone), Member: fullName(row.member), Type: formatEnumLabel(row.communicationType), Direction: formatEnumLabel(row.direction), Subject: row.subject ?? "", Outcome: row.outcome ?? "", "Follow Up": row.followUpRequired ? date(row.followUpDate) : "No", Campaign: row.campaign?.name ?? "", Event: row.event?.title ?? "" })), [{ label: "Communication logs", value: rows.length }, { label: "Follow-ups", value: rows.filter((row) => row.followUpRequired).length }]);
    }
    case "PAYMENT_RECONCILIATION": {
      const rows = await prisma.paymentImportItem.findMany({ where: { organizationId, ...days("transactionDate"), ...(memberId ? { matchedMemberId: memberId } : {}), ...(campaignId ? { matchedCampaignId: campaignId } : {}), ...(eventId ? { matchedEventId: eventId } : {}), ...(status ? { verificationStatus: status as never } : {}) }, include: { matchedMember: true, matchedCampaign: true, matchedEvent: true, batch: true }, orderBy: { transactionDate: "desc" }, take });
      return baseReport(input, ["Date", "Source", "Payer", "Member", "Amount", "Verification", "Posted As", "Transaction ID", "Memo"], rows.map((row) => ({ Date: date(row.transactionDate), Source: formatEnumLabel(row.sourceType), Payer: row.payerName ?? row.payerEmail ?? row.payerPhone ?? "", Member: fullName(row.matchedMember), Amount: money(row.amount), Verification: formatEnumLabel(row.verificationStatus), "Posted As": formatEnumLabel(row.postedAs, ""), "Transaction ID": row.externalTransactionId ?? "", Memo: row.memo ?? "" })), [{ label: "Imported payments", value: rows.length }, { label: "Total imported amount", value: money(total(rows)) }]);
    }
    case "DUES_CURRENT_MEMBERS": {
      const settings = await prisma.orgSettings.findUnique({ where: { organizationId }, select: { gracePeriodDays: true } });
      const lastDueDay = addDays(todayIn(timeZone), -(settings?.gracePeriodDays ?? 0));
      const members = await prisma.orgMember.findMany({
        where: {
          organizationId,
          membershipStatus: "active",
          isDelinquent: false,
          ...(categoryId ? { membershipCategoryId: categoryId } : {}),
        },
        include: {
          membershipCategory: { select: { name: true } },
          duesCharges: { where: { status: { in: ["PENDING", "PARTIAL"] } }, select: { amountDue: true, amountPaid: true, status: true, dueDate: true, adjustments: { select: { amount: true } } } },
          duesPayments: {
            where: { voidedAt: null },
            orderBy: { paymentDate: "desc" },
            select: { paymentDate: true, method: true, ...duesPaymentMoneySelect },
          },
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      });
      // Current is somebody with nothing overdue. Who owes something and has
      // paid nothing isn't current either, whatever the due date says.
      const rows = members
        .map((member) => ({ ...member, duesPayments: member.duesPayments.filter((payment) => keptCents(payment) > 0) }))
        .filter((member) => {
          const owing = member.duesCharges.filter((charge) => owedCents(charge) > 0);
          return owing.length === 0 || (member.duesPayments.length > 0 && owing.every((charge) => calendarDay(charge.dueDate, timeZone) >= lastDueDay));
        })
        .slice(0, take);
      return baseReport(
        input,
        ["Name", "Email", "Phone", "Category", "Join Date", "Total Paid", "Last Payment Date", "Last Payment Amount", "Last Payment Method"],
        rows.map((row) => ({
          Name: fullName(row),
          Email: row.email ?? "",
          Phone: row.phone ?? "",
          Category: row.membershipCategory?.name ?? "",
          "Join Date": date(row.joinDate),
          "Total Paid": money(sumKeptDues(row.duesPayments)),
          "Last Payment Date": row.duesPayments[0] ? date(row.duesPayments[0].paymentDate) : "",
          "Last Payment Amount": row.duesPayments[0] ? money(keptCents(row.duesPayments[0]) / 100) : "",
          "Last Payment Method": row.duesPayments[0] ? formatEnumLabel(row.duesPayments[0].method) : "",
        })),
        [{ label: "Members current on dues", value: rows.length }],
        // Mirror the desktop "Dues Current" report: PDF just needs Name + how
        // much they've paid in total; CSV/XLSX keep full contact/payment detail.
        { pdfColumns: ["Name", "Total Paid"] }
      );
    }
    case "FULL_YEAR_DUES_PAID": {
      // Analogous to the desktop app's "Members with Full Year Dues Paid"
      // report, but not numerically identical: desktop compares total dues
      // payments in the calendar year against a flat (current monthly rate
      // × 12) target, with no per-period charge ledger and no brought-forward
      // check. This version uses the actual DuesCharge ledger for the period
      // (correctly reflecting rate changes and partial-year membership) and
      // additionally excludes anyone who still owes money from before the
      // period — a member isn't "fully paid" if they're carrying a prior
      // unpaid balance, even if this period's charges are covered.
      // Defaults to the current calendar year when no date range is given,
      // like desktop's year picker; the portal's generic start/end pickers
      // let an org run it for any period, not just a full calendar year.
      const [yearStart, yearEnd] = yearDays(Number(todayIn(timeZone).slice(0, 4)));
      const periodStart = start ?? yearStart;
      const periodEnd = end ?? yearEnd;

      const charges = await prisma.duesCharge.findMany({
        where: {
          organizationId,
          ...inDays("dueDate", periodStart, periodEnd, timeZone),
          status: { not: "VOID" },
          ...(categoryId ? { member: { membershipCategoryId: categoryId } } : {}),
        },
        include: {
          member: { select: { id: true, firstName: true, lastName: true, preferredName: true, email: true, phone: true, joinDate: true, membershipCategory: { select: { name: true } } } },
          adjustments: { select: { amount: true } },
        },
      });

      const byMember = new Map<
        string,
        { member: (typeof charges)[number]["member"]; totalDue: number; totalPaid: number; totalAdjustments: number; owed: number }
      >();
      for (const charge of charges) {
        const existing = byMember.get(charge.memberId) ?? { member: charge.member, totalDue: 0, totalPaid: 0, totalAdjustments: 0, owed: 0 };
        existing.totalDue += Number(charge.amountDue);
        existing.totalPaid += Number(charge.amountPaid);
        // An overpaid month doesn't pay for another one: that needs its credit to be used.
        existing.owed += owedCents(charge);
        existing.totalAdjustments += charge.adjustments.reduce((sum, adjustment) => sum + Number(adjustment.amount), 0);
        byMember.set(charge.memberId, existing);
      }

      const inPeriodCandidates = [...byMember.entries()].filter(
        ([, entry]) => entry.totalDue > 0 && entry.owed === 0
      );

      // A member isn't truly "fully paid" if they still owe money from before
      // this period — check for any unpaid balance carried forward, even
      // though their in-period charges are covered.
      const priorCharges =
        inPeriodCandidates.length === 0
          ? []
          : await prisma.duesCharge.findMany({
              where: {
                organizationId,
                ...inDays("dueDate", null, addDays(periodStart, -1), timeZone),
                status: { not: "VOID" },
                memberId: { in: inPeriodCandidates.map(([memberId]) => memberId) },
              },
              select: { memberId: true, amountDue: true, amountPaid: true, status: true, adjustments: { select: { amount: true } } },
            });
      const priorBalanceByMember = new Map<string, number>();
      for (const charge of priorCharges) {
        priorBalanceByMember.set(charge.memberId, (priorBalanceByMember.get(charge.memberId) ?? 0) + owedCents(charge));
      }

      const fullyPaid = inPeriodCandidates
        .filter(([memberId]) => (priorBalanceByMember.get(memberId) ?? 0) <= 0)
        .map(([, entry]) => entry)
        .sort((a, b) => (a.member.lastName + a.member.firstName).localeCompare(b.member.lastName + b.member.firstName))
        .slice(0, take);

      return baseReport(
        input,
        ["Name", "Email", "Phone", "Category", "Join Date", "Total Due", "Paid in Year", "Adjustments"],
        fullyPaid.map((entry) => ({
          Name: fullName(entry.member),
          Email: entry.member.email ?? "",
          Phone: entry.member.phone ?? "",
          Category: entry.member.membershipCategory?.name ?? "",
          "Join Date": date(entry.member.joinDate),
          "Total Due": money(entry.totalDue),
          "Paid in Year": money(entry.totalPaid),
          Adjustments: money(entry.totalAdjustments),
        })),
        [
          { label: "Members fully paid", value: fullyPaid.length },
          {
            label: "Excluded for prior-year balance",
            value: inPeriodCandidates.length - fullyPaid.length,
          },
        ],
        // Slim PDF to Name + amount paid, matching the desktop app; CSV/XLSX
        // keep full contact/category detail.
        { pdfColumns: ["Name", "Paid in Year"] }
      );
    }
    case "DUES_PAYMENT_DETAIL": {
      const lines = await duesLines({ organizationId, ...(memberId ? { memberId } : {}) }, range);
      return baseReport(
        input,
        ["Date", "Type", "Member", "Email", "Phone", "Amount", "Method", "Account", "Period Start", "Period End", "Charge Amount", "Charge Status", "Reference", "Original Payment Date"],
        lines.slice(0, take).map(({ payment, day, cents, move }) => ({
          Date: date(day),
          Type: move ? MOVE_LABEL[move.kind] : "Payment",
          Member: fullName(payment.member),
          Email: payment.member.email ?? "",
          Phone: payment.member.phone ?? "",
          Amount: money(cents / 100),
          Method: formatEnumLabel(payment.method),
          Account: payment.duesAccount?.name ?? "",
          "Period Start": date(payment.duesCharge?.periodStart),
          "Period End": date(payment.duesCharge?.periodEnd),
          "Charge Amount": payment.duesCharge ? money(payment.duesCharge.amountDue) : "",
          "Charge Status": payment.duesCharge ? formatEnumLabel(payment.duesCharge.status) : "",
          Reference: (move ? move.reference : payment.reference) ?? "",
          "Original Payment Date": move ? date(payment.paymentDate) : "",
        })),
        [
          { label: "Total collected", value: money(sumLines(lines) / 100) },
          { label: "Received", value: money(sumLines(lines.filter((line) => !line.move)) / 100) },
          { label: "Refunded or reversed", value: money(sumLines(lines.filter((line) => line.move)) / 100) },
          { label: "Payments", value: lines.filter((line) => !line.move).length },
        ],
        // A page has room for ten columns; the files for spreadsheets have all of them.
        { pdfColumns: ["Date", "Type", "Member", "Amount", "Method", "Reference", "Original Payment Date", "Account", "Charge Status"] }
      );
    }
    case "CAMPAIGN_PAYERS": {
      const lines = await giftLines({ organizationId, ...(campaignId ? { campaignId } : {}), ...(eventId ? { eventId } : {}) }, range);
      return baseReport(
        input,
        ["Date", "Type", "Member / Contributor", "Email", "Phone", "Amount", "Payment Method", "Campaign", "Event", "Source", "Dispute", "Original Payment Date", "Refund Reference"],
        lines.slice(0, take).map(({ gift, day, cents, move }) => ({
          Date: date(day),
          Type: move ? MOVE_LABEL[move.kind] : "Contribution",
          "Member / Contributor": fullName(gift.member) || (gift.contributorName ?? "Anonymous"),
          Email: gift.member?.email ?? "",
          Phone: gift.member?.phone ?? "",
          Amount: money(cents / 100),
          "Payment Method": formatEnumLabel(gift.paymentMethod),
          Campaign: gift.campaign?.name ?? "",
          Event: gift.event?.title ?? "",
          Source: formatEnumLabel(gift.source),
          Dispute: move ? "" : DISPUTE_LABELS[disputeShown(gift.providerDisputeStatus) ?? "none"],
          "Original Payment Date": move ? date(gift.contributionDate) : "",
          "Refund Reference": refundReference(move),
        })),
        [
          { label: "Total raised", value: money(sumLines(lines) / 100) },
          { label: "Contributions", value: lines.filter((line) => !line.move).length },
          { label: "Unique contributors", value: new Set(lines.filter((line) => !line.move).map(({ gift }) => gift.memberId ?? gift.contributorName ?? "anon")).size },
        ],
      );
    }
    default:
      return baseReport(input, ["Message"], [{ Message: "Unsupported report type" }], []);
  }
}
