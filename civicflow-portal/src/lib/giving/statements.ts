import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { FinanceError } from "@/lib/finance-errors";
import { entryLock } from "@/lib/payments/duplicate-entry";
import { toWinAnsiSafe } from "@/lib/pdf-text";
import { ensureContributionsEnabled } from "./module";
import { type GiftMoney, disputeShown, giftMoneySelect, goneCents, netGift, netGiftCents, refundShown, sumNetGifts, toCents } from "./net-gift";
import { logGivingEvent } from "./telemetry";
import { calendarDay, inDays, yearDays } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * CORE-GIVE-G — contribution statements (docs/core-contributions-giving.md
 * §7). A statement is an ISSUED ARTIFACT: the PDF is built once, stored,
 * and never altered (§94) — corrections issue version N+1 and mark the
 * prior SUPERSEDED. §31: the title is always "Contribution Statement";
 * wording stays neutral unless the organization configured classifications.
 */

export interface StatementSubject {
  memberId?: string | null;
  contributorUserId?: string | null;
}

function subjectWhere(subject: StatementSubject) {
  const clauses = [];
  if (subject.memberId) clauses.push({ memberId: subject.memberId });
  if (subject.contributorUserId) clauses.push({ contributorUserId: subject.contributorUserId });
  if (clauses.length === 0) throw new FinanceError("A statement needs a subject.");
  return { OR: clauses };
}

export async function collectStatementData(organizationId: string, subject: StatementSubject, year: number) {
  const periodStart = new Date(Date.UTC(year, 0, 1));
  const periodEnd = new Date(Date.UTC(year + 1, 0, 1));
  const timeZone = await getOrganizationTimeZone(organizationId);
  const found = await prisma.contribution.findMany({
    where: {
      organizationId,
      ...subjectWhere(subject),
      voidedAt: null,
      statementEligible: true,
      ...inDays("contributionDate", ...yearDays(year), timeZone),
    },
    orderBy: { contributionDate: "asc" },
    select: {
      contributionNumber: true,
      contributionDate: true,
      ...giftMoneySelect,
      goodsServicesValue: true,
      processingCostCoverageAmount: true,
      taxDeductibilityClassification: true,
      notes: true,
      fund: { select: { name: true } },
      campaign: { select: { name: true } },
      contributionProgram: { select: { name: true, receiptLanguage: true } },
    },
  });
  // A gift that was returned in full is no contribution any more.
  const rows = found.filter((row) => netGiftCents(row) > 0);
  return { periodStart, periodEnd, timeZone, found, rows, total: sumNetGifts(rows) };
}

/** Shown under a gift, whose own line is what is left of it after refunds. */
function giftNotes(row: GiftMoney): string[] {
  const refunded = refundShown(row);
  return [
    ...(refunded !== null ? [`              Gift of $${Number(row.amount).toFixed(2)}, of which $${refunded.toFixed(2)} was refunded`] : []),
    ...(disputeShown(row.providerDisputeStatus) === "open" ? ["              This payment is being disputed with the bank"] : []),
  ];
}

/** §31 footer: neutral unless the organization configured classifications. */
export function statementFooter(rows: { taxDeductibilityClassification: string }[]): string {
  const classifications = new Set(rows.map((row) => row.taxDeductibilityClassification));
  classifications.delete("DEDUCTIBILITY_NOT_CONFIGURED");
  if (classifications.size === 0) {
    return "This statement is a record of contributions received. Consult the organization regarding tax treatment of these contributions.";
  }
  if (classifications.has("NOT_DEDUCTIBLE") && classifications.size === 1) {
    return "The organization has indicated these contributions are not tax-deductible.";
  }
  return "The organization has classified some contributions as potentially tax-deductible. Where noted, the value of goods or services received reduces the potential contribution component. This statement is not tax advice; consult the organization and your tax advisor.";
}

async function buildStatementPdf(input: {
  organizationName: string;
  subjectName: string;
  year: number;
  rows: Awaited<ReturnType<typeof collectStatementData>>["rows"];
  total: number;
  version: number;
  timeZone: string;
}): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([612, 792]);
  let y = 792 - 48;

  function line(text: string, options: { size?: number; useBold?: boolean; gray?: boolean; x?: number } = {}) {
    const size = options.size ?? 10;
    const usedFont = options.useBold ? bold : font;
    if (y < 60) {
      page = pdf.addPage([612, 792]);
      y = 792 - 48;
    }
    page.drawText(toWinAnsiSafe(text), {
      x: options.x ?? 48,
      y,
      size,
      font: usedFont,
      color: options.gray ? rgb(0.35, 0.4, 0.47) : rgb(0.08, 0.11, 0.18),
    });
    y -= 15;
  }

  line(input.organizationName, { gray: true });
  y -= 4;
  line(`${input.year} Contribution Statement`, { size: 16, useBold: true });
  line(input.subjectName, { size: 12 });
  line(`Statement period: January 1, ${input.year} - December 31, ${input.year} · Version ${input.version}`, { gray: true });
  y -= 10;
  line("Date          Fund / Designation                          Amount", { useBold: true });
  for (const row of input.rows) {
    const designation = row.fund?.name ?? row.campaign?.name ?? "General";
    const date = calendarDay(row.contributionDate, input.timeZone);
    line(`${date}    ${designation.padEnd(40).slice(0, 40)}  $${netGift(row).toFixed(2)}`);
    for (const note of giftNotes(row)) line(note, { gray: true, size: 8 });
    if (row.goodsServicesValue !== null && Number(row.goodsServicesValue) > 0) {
      const goods = Number(row.goodsServicesValue);
      line(
        `              Amount received $${netGift(row).toFixed(2)} · Goods/services $${goods.toFixed(2)} · Potential contribution component $${Math.max(0, netGift(row) - goods).toFixed(2)}`,
        { gray: true, size: 8 }
      );
    }
    // CONNECT-F (§38/§39): disclosed for transparency, never counted toward
    // the statement total or the deductible amount — `amount` above is
    // already the base/fund-principal figure with coverage excluded.
    if (row.processingCostCoverageAmount !== null && Number(row.processingCostCoverageAmount) > 0) {
      line(
        `              Plus $${Number(row.processingCostCoverageAmount).toFixed(2)} processing-cost coverage you chose to add (not a contribution; not included above)`,
        { gray: true, size: 8 }
      );
    }
  }
  if (input.rows.length === 0) line("Everything given in this period was returned.");
  y -= 6;
  line(`Total contributions reflected on statement: $${input.total.toFixed(2)}`, { useBold: true });
  y -= 10;
  if (input.rows.length > 0) line(statementFooter(input.rows), { gray: true, size: 8 });

  return pdf.save();
}

const MOVED_ON = "A statement for this person and year was issued a moment ago. Reload the page to see it.";

/** Everything issued for one person or household and year: the current ones, newest first, and the next free version. */
async function issuedSoFar(db: Prisma.TransactionClient, whose: Prisma.ContributionStatementWhereInput) {
  const issued = await db.contributionStatement.findMany({
    where: whose,
    orderBy: [{ version: "desc" }, { generatedAt: "desc" }, { id: "desc" }],
    select: { id: true, version: true, status: true },
  });
  return { current: issued.filter((row) => row.status === "GENERATED"), next: Math.max(0, ...issued.map((row) => row.version)) + 1 };
}

/** A replacement says why, and which statement it replaces: a second press of the same button names one that is already replaced. */
function checkReplacement(current: { id: string }[], input: { reason?: string | null; replacesId?: string | null }) {
  if (current.length > 0 && !input.reason?.trim()) {
    throw new FinanceError("A reason is required to reissue an already-generated statement.", 409);
  }
  if (input.replacesId === undefined) return;
  if (input.replacesId === null ? current.length > 0 : !current.some((row) => row.id === input.replacesId)) throw new FinanceError(MOVED_ON, 409);
}

/**
 * Files the finished PDF as the one current statement. Building and storing it
 * takes a moment, and somebody else may have issued one meanwhile. This one was
 * then made as the successor of a statement that isn't current any more: it is
 * dropped, and the officer is told. One after the other, never two current ones.
 * The audit entry is written with it: both or neither.
 */
async function fileStatement(
  whose: Prisma.ContributionStatementWhereInput & { organizationId: string; year: number },
  before: Awaited<ReturnType<typeof issuedSoFar>>,
  data: Prisma.ContributionStatementUncheckedCreateInput,
  audit: { action: string; actorEmail?: string | null; metadata: Prisma.InputJsonObject }
) {
  const { createAuditEvent } = await import("@/lib/audit");
  try {
    return await prisma.$transaction(async (tx) => {
      await entryLock(tx, `statement:${whose.organizationId}:${whose.year}`);
      const { current, next } = await issuedSoFar(tx, whose);
      if (current[0]?.id !== before.current[0]?.id || next !== before.next) throw new FinanceError(MOVED_ON, 409);
      const statement = await tx.contributionStatement.create({ data });
      // All of them: an earlier version of this code could leave several.
      if (current.length > 0) {
        await tx.contributionStatement.updateMany({ where: { id: { in: current.map((row) => row.id) } }, data: { status: "SUPERSEDED", supersededById: statement.id } });
      }
      await createAuditEvent({
        organizationId: whose.organizationId,
        actorUserId: data.generatedByUserId,
        actorEmail: audit.actorEmail ?? null,
        action: audit.action,
        entityType: "contribution_statement",
        entityId: statement.id,
        metadata: {
          ...audit.metadata,
          year: whose.year,
          version: statement.version,
          reissue: current.length > 0,
          ...(current.length > 0 ? { reason: data.reason ?? null, replaced: current.map((row) => ({ id: row.id, version: row.version })) } : {}),
        },
        tx,
      });
      return statement;
    });
  } catch (error) {
    // The file goes, unless a statement points to it after all (the answer to a completed step got lost).
    // If it can't be removed, it only takes up space.
    await (async () => {
      if (!(error instanceof FinanceError) && (await prisma.contributionStatement.count({ where: { objectKey: data.objectKey } })) > 0) return;
      await (await import("@/lib/storage")).deleteObjectFromSpaces(data.objectKey);
    })().catch(() => undefined);
    throw error;
  }
}

export interface GenerateStatementInput {
  organizationId: string;
  subject: StatementSubject;
  subjectName: string;
  year: number;
  reason?: string | null;
  /** The statement on the officer's screen; null when there was none. Left out: not checked. */
  replacesId?: string | null;
  generatedByUserId: string;
  generatedByEmail?: string | null;
}

/** Generates version N+1, stores the PDF, supersedes the prior GENERATED
 * version (§94), audits. */
export async function generateStatement(input: GenerateStatementInput) {
  await ensureContributionsEnabled(input.organizationId);
  const { periodStart, periodEnd, timeZone, found, rows, total } = await collectStatementData(input.organizationId, input.subject, input.year);

  const { memberId, contributorUserId } = input.subject;
  const whose = {
    organizationId: input.organizationId,
    year: input.year,
    // Also one issued to the same login without, or before, the member record.
    ...(memberId ? { OR: [{ memberId }, ...(contributorUserId ? [{ memberId: null, contributorUserId }] : [])] } : { contributorUserId }),
  };
  const before = await issuedSoFar(prisma, whose);
  // Nothing left: no statement. But one already issued can still be replaced, by a statement of $0.00.
  if (rows.length === 0 && !(before.current.length > 0 && found.length > 0)) {
    throw new FinanceError(`No statement-eligible contributions in ${input.year}.`, 404);
  }
  checkReplacement(before.current, input);

  const organization = await prisma.organization.findUnique({ where: { id: input.organizationId }, select: { name: true } });
  const bytes = await buildStatementPdf({
    organizationName: organization?.name ?? "Organization",
    subjectName: input.subjectName,
    year: input.year,
    rows,
    total,
    version: before.next,
    timeZone,
  });

  const { buildSafeObjectKey, uploadBufferToSpaces } = await import("@/lib/storage");
  const objectKey = buildSafeObjectKey(`statements/${input.organizationId}`, `statement-${input.year}-v${before.next}.pdf`);
  await uploadBufferToSpaces({ key: objectKey, buffer: Buffer.from(bytes), contentType: "application/pdf" });

  const statement = await fileStatement(whose, before, {
    organizationId: input.organizationId,
    memberId: input.subject.memberId ?? null,
    contributorUserId: input.subject.contributorUserId ?? null,
    year: input.year,
    periodStart,
    periodEnd,
    version: before.next,
    reason: input.reason?.trim() || null,
    totalAmount: new Prisma.Decimal(total.toFixed(2)),
    contributionCount: rows.length,
    objectKey,
    generatedByUserId: input.generatedByUserId,
  }, { action: "giving.statement_generated", actorEmail: input.generatedByEmail, metadata: { total } });
  logGivingEvent("GIVING_STATEMENT_GENERATED", { organizationId: input.organizationId, statementId: statement.id });
  return statement;
}

/**
 * Current statements whose total differs from their gifts as they now stand:
 * a refund or lost dispute came later, wasn't subtracted by an earlier version
 * of this code, or was subtracted and then rejected by the bank. Gifts recorded
 * after the statement are left out: they make it incomplete, not wrong.
 */
async function statementsMadeWrong(organizationId: string, year: number, eligible: Prisma.ContributionWhereInput): Promise<string[]> {
  const returned = await prisma.contribution.findMany({
    where: {
      AND: [
        eligible,
        {
          OR: [
            { refundedAmount: { gt: 0 } },
            { providerDisputeStatus: "lost" },
            { refundEvents: { some: { status: { in: ["failed", "canceled"] } } } },
          ],
        },
      ],
    },
    select: { memberId: true, contributorUserId: true, member: { select: { householdId: true } } },
  });
  if (returned.length === 0) return [];
  const ids = (values: (string | null | undefined)[]) => [...new Set(values.filter((id): id is string => Boolean(id)))];
  const statements = await prisma.contributionStatement.findMany({
    where: {
      organizationId,
      year,
      status: "GENERATED",
      OR: [
        { memberId: { in: ids(returned.map((gift) => gift.memberId)) } },
        { contributorUserId: { in: ids(returned.map((gift) => gift.contributorUserId)) } },
        { householdId: { in: ids(returned.map((gift) => gift.member?.householdId)) } },
      ],
    },
    orderBy: { generatedAt: "desc" },
    include: {
      member: { select: { firstName: true, lastName: true } },
      contributorUser: { select: { displayName: true, email: true } },
      household: { select: { name: true } },
    },
  });
  const wrong: string[] = [];
  for (const statement of statements) {
    const subject = statement.householdId ? { member: { householdId: statement.householdId } } : subjectWhere(statement);
    const gifts = await prisma.contribution.findMany({
      where: { AND: [eligible, subject, { createdAt: { lte: statement.generatedAt } }] },
      select: giftMoneySelect,
    });
    const now = sumNetGifts(gifts);
    if (toCents(now) === toCents(statement.totalAmount)) continue;
    const name = statement.household
      ? `${statement.household.name} (household)`
      : statement.member
        ? `${statement.member.firstName} ${statement.member.lastName}`.trim()
        : (statement.contributorUser?.displayName ?? statement.contributorUser?.email ?? "—");
    wrong.push(`${name} v${statement.version}, $${Number(statement.totalAmount).toFixed(2)} instead of $${now.toFixed(2)}`);
  }
  return wrong;
}

/** §96 pre-generation exception report — resolve these before bulk runs. */
export async function statementExceptions(organizationId: string, year: number) {
  const timeZone = await getOrganizationTimeZone(organizationId);
  const inYear = { organizationId, voidedAt: null as null, ...inDays("contributionDate", ...yearDays(year), timeZone) };

  const [unattributed, unassignedFund, duplicates, outdated] = await Promise.all([
    prisma.contribution.count({
      where: { ...inYear, statementEligible: true, memberId: null, contributorUserId: null, contributorName: null, anonymityMode: "NONE" },
    }),
    prisma.contribution.count({ where: { ...inYear, statementEligible: true, fundId: null, campaignId: null } }),
    prisma.contribution.groupBy({
      by: ["providerPaymentIntentId"],
      where: { ...inYear, providerPaymentIntentId: { not: null } },
      _count: true,
      having: { providerPaymentIntentId: { _count: { gt: 1 } } },
    }),
    statementsMadeWrong(organizationId, year, { ...inYear, statementEligible: true }),
  ]);

  const exceptions: { kind: string; description: string; count: number }[] = [];
  if (unattributed > 0) {
    exceptions.push({
      kind: "unattributed",
      description: "Contribution(s) with no member, user, or name attribution and not marked anonymous.",
      count: unattributed,
    });
  }
  if (unassignedFund > 0) {
    exceptions.push({
      kind: "unassigned_designation",
      description: 'Contribution(s) with no fund or campaign designation — they will appear as "General".',
      count: unassignedFund,
    });
  }
  if (duplicates.length > 0) {
    exceptions.push({ kind: "duplicate_provider_reference", description: "Duplicate provider payment references.", count: duplicates.length });
  }
  if (outdated.length > 0) {
    exceptions.push({
      kind: "refund_after_statement",
      description: `Issued statement(s) with a wrong total because of a refund or dispute. They stay as issued until a new version replaces them: ${outdated.slice(0, 20).join("; ")}${outdated.length > 20 ? "; and others" : ""}`,
      count: outdated.length,
    });
  }
  return exceptions;
}

/** CORE-GIVE-H — household statement (§29/§30). Mode-gated: refused in
 * INDIVIDUAL_PRIVATE; STATEMENT_ONLY renders per-member subtotals with no
 * transaction rows; SHARED renders full transactions. Same §94 version
 * chain as individual statements. */
export async function generateHouseholdStatement(input: {
  organizationId: string;
  householdId: string;
  year: number;
  reason?: string | null;
  /** The statement on the officer's screen; null when there was none. Left out: not checked. */
  replacesId?: string | null;
  generatedByUserId: string;
  generatedByEmail?: string | null;
}) {
  await ensureContributionsEnabled(input.organizationId);
  const { getHouseholdGivingSettings } = await import("./households");
  const { enabled, mode } = await getHouseholdGivingSettings(input.organizationId);
  if (!enabled || mode === "INDIVIDUAL_PRIVATE") {
    throw new FinanceError("Household statements are not enabled under this organization's privacy settings.", 409);
  }

  const household = await prisma.household.findFirst({
    where: { id: input.householdId, organizationId: input.organizationId },
    include: { members: { select: { id: true, firstName: true, lastName: true, userId: true } } },
  });
  if (!household) throw new FinanceError("Household not found.", 404);
  const memberIds = household.members.map((member) => member.id);

  const periodStart = new Date(Date.UTC(input.year, 0, 1));
  const periodEnd = new Date(Date.UTC(input.year + 1, 0, 1));
  const timeZone = await getOrganizationTimeZone(input.organizationId);
  const found = await prisma.contribution.findMany({
    where: {
      organizationId: input.organizationId,
      memberId: { in: memberIds },
      voidedAt: null,
      statementEligible: true,
      ...inDays("contributionDate", ...yearDays(input.year), timeZone),
    },
    orderBy: { contributionDate: "asc" },
    select: {
      memberId: true,
      contributionDate: true,
      ...giftMoneySelect,
      goodsServicesValue: true,
      taxDeductibilityClassification: true,
      fund: { select: { name: true } },
      campaign: { select: { name: true } },
    },
  });
  const rows = found.filter((row) => netGiftCents(row) > 0);
  const total = sumNetGifts(rows);

  const whose = { organizationId: input.organizationId, year: input.year, householdId: household.id };
  const before = await issuedSoFar(prisma, whose);
  // Nothing left: no statement. But one already issued can still be replaced, by a statement of $0.00.
  if (rows.length === 0 && !(before.current.length > 0 && found.length > 0)) {
    throw new FinanceError(`No statement-eligible contributions in ${input.year}.`, 404);
  }
  checkReplacement(before.current, input);

  // Build the PDF with per-member subtotals; SHARED mode adds transactions.
  const nameFor = new Map(household.members.map((member) => [member.id, `${member.firstName} ${member.lastName}`.trim()]));

  const organization = await prisma.organization.findUnique({ where: { id: input.organizationId }, select: { name: true } });
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([612, 792]);
  let y = 792 - 48;
  const line = (text: string, options: { size?: number; useBold?: boolean; gray?: boolean } = {}) => {
    if (y < 60) {
      page = pdf.addPage([612, 792]);
      y = 792 - 48;
    }
    page.drawText(toWinAnsiSafe(text), {
      x: 48,
      y,
      size: options.size ?? 10,
      font: options.useBold ? bold : font,
      color: options.gray ? rgb(0.35, 0.4, 0.47) : rgb(0.08, 0.11, 0.18),
    });
    y -= 15;
  };

  line(organization?.name ?? "Organization", { gray: true });
  y -= 4;
  line(`${input.year} Household Contribution Statement`, { size: 16, useBold: true });
  line(household.name, { size: 12 });
  line(`Statement period: January 1, ${input.year} - December 31, ${input.year} · Version ${before.next}`, { gray: true });
  y -= 10;
  for (const member of household.members) {
    const gifts = rows.filter((row) => row.memberId === member.id);
    const refunded = gifts.reduce((sum, row) => sum + goneCents(row), 0) / 100;
    line(`${nameFor.get(member.id)}: $${sumNetGifts(gifts).toFixed(2)}${refunded > 0 ? ` (after refunds of $${refunded.toFixed(2)})` : ""}`);
  }
  line(`Household statement total: $${total.toFixed(2)}`, { useBold: true });
  if (rows.length === 0) line("Everything given in this period was returned.");
  if (mode === "HOUSEHOLD_SHARED" && rows.length > 0) {
    y -= 10;
    line("Date          Member                    Fund / Designation             Amount", { useBold: true });
    for (const row of rows) {
      const designation = row.fund?.name ?? row.campaign?.name ?? "General";
      const memberName = row.memberId ? (nameFor.get(row.memberId) ?? "Member") : "Member";
      line(
        `${calendarDay(row.contributionDate, timeZone)}    ${memberName.padEnd(24).slice(0, 24)}  ${designation.padEnd(28).slice(0, 28)}  $${netGift(row).toFixed(2)}`
      );
      for (const note of giftNotes(row)) line(note, { gray: true, size: 8 });
    }
  }
  y -= 10;
  if (rows.length > 0) line(statementFooter(rows), { gray: true, size: 8 });
  const bytes = await pdf.save();

  const { buildSafeObjectKey, uploadBufferToSpaces } = await import("@/lib/storage");
  const objectKey = buildSafeObjectKey(
    `statements/${input.organizationId}`,
    `household-statement-${input.year}-v${before.next}.pdf`
  );
  await uploadBufferToSpaces({ key: objectKey, buffer: Buffer.from(bytes), contentType: "application/pdf" });

  const statement = await fileStatement(whose, before, {
    organizationId: input.organizationId,
    householdId: household.id,
    year: input.year,
    periodStart,
    periodEnd,
    version: before.next,
    reason: input.reason?.trim() || null,
    totalAmount: new Prisma.Decimal(total.toFixed(2)),
    contributionCount: rows.length,
    objectKey,
    generatedByUserId: input.generatedByUserId,
  }, { action: "giving.household_statement_generated", actorEmail: input.generatedByEmail, metadata: { householdId: household.id, mode, total } });
  return statement;
}
