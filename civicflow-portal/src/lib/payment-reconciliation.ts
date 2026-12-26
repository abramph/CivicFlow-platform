import type { PaymentImportSourceType, Prisma } from "@prisma/client";
import { calendarDay, isDay, momentDay, storedDay, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { createAuditEvent } from "@/lib/audit";
import { createMemberTimelineEvent } from "@/lib/member-timeline";
import { requireArrivedPayment } from "@/lib/payments/payment-day";
import { prisma } from "@/lib/prisma";
import { recordDuesPayment } from "@/lib/dues-payments";
import { isValidEmail } from "@/lib/email";
import { ValidationError } from "@/lib/validation";

const methodBySource: Partial<Record<PaymentImportSourceType, string>> = {
  ZELLE: "ZELLE",
  CASH_APP: "CASH_APP",
  VENMO: "VENMO",
  PAYPAL: "PAYPAL",
  STRIPE: "STRIPE",
  BANK: "ACH",
  MANUAL_CSV: "OTHER",
  PAYROLL_CHECKOFF: "PAYROLL_CHECKOFF",
  OTHER: "OTHER",
};

function clean(value: unknown) {
  return String(value ?? "").trim();
}

function normalizePhone(value: string | null | undefined) {
  return clean(value).replace(/\D/g, "");
}

function splitCsvLine(line: string) {
  const result: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];
    if (char === '"' && quoted && next === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      result.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current);
  return result.map((item) => item.trim());
}

function findValue(row: Record<string, string>, names: string[]) {
  const normalized = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase().replace(/[^a-z0-9]/g, ""), value]));
  for (const name of names) {
    const value = normalized[name.toLowerCase().replace(/[^a-z0-9]/g, "")];
    if (value) return value;
  }
  return "";
}

/** Every row is looked up in the database while the user waits. */
const MAX_PAYMENT_ROWS = 5000;
/** Each row becomes an object with every column. */
const MAX_PAYMENT_COLUMNS = 100;

export function parsePaymentCsv(csvText: string) {
  const lines = csvText.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  if (lines.length > MAX_PAYMENT_ROWS + 1) {
    throw new ValidationError("This file has too many payments (max 5,000). Please split it.");
  }
  const headers = splitCsvLine(lines[0]);
  if (headers.length > MAX_PAYMENT_COLUMNS) throw new ValidationError("This file has too many columns (max 100).");
  return lines.slice(1).map((line) => {
    const values = splitCsvLine(line);
    return Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]));
  });
}

export async function matchPaymentImportItem(organizationId: string, input: {
  payerEmail?: string | null;
  payerPhone?: string | null;
  payerName?: string | null;
  memo?: string | null;
}) {
  // Malformed input here never matches a real member anyway (every real
  // OrgMember.email is itself well-formed), but validating explicitly avoids
  // running a lookup query keyed on obvious garbage and keeps this file
  // consistent with every other importer's use of the same shared check.
  const payerEmailRaw = clean(input.payerEmail).toLowerCase();
  const payerEmail = isValidEmail(payerEmailRaw) ? payerEmailRaw : "";
  if (payerEmail) {
    const member = await prisma.orgMember.findFirst({
      where: { organizationId, email: { equals: payerEmail, mode: "insensitive" } },
      select: { id: true },
    });
    if (member) return { memberId: member.id, confidence: 95 };
  }

  const payerPhone = normalizePhone(input.payerPhone);
  if (payerPhone) {
    const members = await prisma.orgMember.findMany({
      where: { organizationId, phone: { not: null } },
      select: { id: true, phone: true },
      take: 1000,
    });
    const member = members.find((row) => normalizePhone(row.phone) === payerPhone);
    if (member) return { memberId: member.id, confidence: 90 };
  }

  const text = `${clean(input.payerName)} ${clean(input.memo)}`.toLowerCase();
  if (text) {
    const members = await prisma.orgMember.findMany({
      where: { organizationId },
      select: { id: true, firstName: true, lastName: true, preferredName: true },
      take: 2000,
    });
    const member = members.find((row) => {
      const full = `${row.firstName} ${row.lastName}`.toLowerCase();
      const preferred = `${row.preferredName ?? row.firstName} ${row.lastName}`.toLowerCase();
      return text.includes(full) || text.includes(preferred);
    });
    if (member) return { memberId: member.id, confidence: 70 };
  }

  return { memberId: null, confidence: 0 };
}

/** The day a payment file names. Files write it in many ways, always as the day alone or with a clock. */
export function readImportedDay(text: string, timeZone: string, now = new Date()): string {
  const value = text.trim();
  if (!value) return todayIn(timeZone, now);
  // An exact moment (with a zone) is the day it was for the organization.
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(value)) return calendarDay(value, timeZone);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(value);
  const american = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?!\d)/.exec(value);
  const parts = iso ? [iso[1], iso[2], iso[3]] : american ? [american[3].padStart(4, "20"), american[1], american[2]] : null;
  if (parts) {
    const day = `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
    if (isDay(day)) return day;
  } else {
    // "Mar 5, 2026": written and read back as UTC, so the server's own clock plays no part.
    const date = new Date(`${value} UTC`);
    if (!Number.isNaN(date.getTime())) return momentDay(date, "UTC");
  }
  throw new ValidationError(`The date "${value}" can't be read. Use month/day/year.`);
}

export async function buildPaymentImportItemData(organizationId: string, sourceType: PaymentImportSourceType, row: Record<string, string>) {
  const payerName = findValue(row, ["payer name", "name", "customer", "sender", "from"]);
  const payerEmail = findValue(row, ["payer email", "email", "sender email"]);
  const payerPhone = findValue(row, ["payer phone", "phone", "sender phone"]);
  const memo = findValue(row, ["memo", "description", "note", "notes", "message"]);
  const externalTransactionId = findValue(row, ["transaction id", "transaction", "id", "reference", "confirmation"]);
  const amountText = findValue(row, ["amount", "gross", "net", "total"]).replace(/[$,]/g, "");
  const dateText = findValue(row, ["date", "transaction date", "created", "paid at"]);
  const timeZone = await getOrganizationTimeZone(organizationId);
  const match = await matchPaymentImportItem(organizationId, { payerName, payerEmail, payerPhone, memo });

  return {
    sourceType,
    externalTransactionId: externalTransactionId || null,
    transactionDate: storedDay(readImportedDay(dateText, timeZone)),
    payerName: payerName || null,
    payerEmail: payerEmail || null,
    payerPhone: payerPhone || null,
    amount: Number(amountText || 0),
    memo: memo || null,
    rawData: row as Prisma.InputJsonValue,
    matchedMemberId: match.memberId,
    matchConfidence: match.confidence,
  };
}

export async function postPaymentImportItem(input: {
  organizationId: string;
  itemId: string;
  postedAs: "DUES_PAYMENT" | "CONTRIBUTION";
  actorUserId?: string | null;
  actorEmail?: string | null;
  memberId?: string | null;
  duesChargeId?: string | null;
  campaignId?: string | null;
  eventId?: string | null;
  receiptRequested?: boolean;
  confirmOverpayment?: boolean;
}) {
  const item = await prisma.paymentImportItem.findFirst({
    where: { id: input.itemId, organizationId: input.organizationId },
  });
  if (!item) throw new Error("Import item not found");
  if (item.verificationStatus === "POSTED" || item.postedAs) throw new Error("Import item has already been posted");
  if (item.verificationStatus !== "VERIFIED") throw new Error("Only verified items can be posted");
  const memberId = input.memberId || item.matchedMemberId;
  if (!memberId) throw new Error("Select a member before posting");

  const member = await prisma.orgMember.findFirst({ where: { id: memberId, organizationId: input.organizationId } });
  if (!member) throw new Error("Member not found in organization");
  await requireArrivedPayment(input.organizationId, item.transactionDate);

  if (input.postedAs === "DUES_PAYMENT") {
    const charge = input.duesChargeId
      ? await prisma.duesCharge.findFirst({ where: { id: input.duesChargeId, organizationId: input.organizationId, memberId } })
      : null;
    // A requested charge that is not this member's charge in this organization
    // must fail the post, not silently post the payment unallocated.
    if (input.duesChargeId && !charge) throw new Error("Dues charge not found for this member in organization");
    const method = (methodBySource[item.sourceType] ?? "OTHER") as "ZELLE" | "CASH_APP" | "VENMO" | "PAYPAL" | "STRIPE" | "ACH" | "PAYROLL_CHECKOFF" | "OTHER";
    const payment = await prisma.$transaction(async (tx) => {
      // Claim the verified import item before creating any financial record.
      // A concurrent request must not post the same item twice.
      const claim = await tx.paymentImportItem.updateMany({
        where: { id: item.id, organizationId: input.organizationId, verificationStatus: "VERIFIED", postedAs: null },
        data: { verificationStatus: "POSTED", postedAs: "DUES_PAYMENT" },
      });
      if (claim.count !== 1) throw new Error("Import item has already been posted or is no longer verified");
      const row = await recordDuesPayment(
        {
          organizationId: input.organizationId,
          memberId,
          duesChargeId: charge?.id ?? null,
          duesAccountId: charge?.duesAccountId ?? null,
          amount: Number(item.amount),
          paymentDate: item.transactionDate,
          method,
          reference: item.externalTransactionId,
          notes: item.memo,
          createdByUserId: input.actorUserId,
          charge,
          overpaymentConfirmed: input.confirmOverpayment === true,
        },
        tx
      );
      await tx.paymentImportItem.update({
        where: { id: item.id },
        data: { verificationStatus: "POSTED", postedAs: "DUES_PAYMENT", postedDuesPaymentId: row.id, matchedMemberId: memberId, matchedDuesChargeId: charge?.id ?? item.matchedDuesChargeId, reviewedByUserId: input.actorUserId ?? null, reviewedAt: new Date() },
      });
      return row;
    });
    await createMemberTimelineEvent({ organizationId: input.organizationId, memberId, eventType: "PAYMENT_RECORDED", title: "Electronic dues payment posted", newValue: { importItemId: item.id, duesPaymentId: payment.id, amount: payment.amount.toString() }, occurredAt: payment.paymentDate, createdByUserId: input.actorUserId });
    await createAuditEvent({ organizationId: input.organizationId, actorUserId: input.actorUserId, actorEmail: input.actorEmail, action: "payment_import.post_dues", entityType: "payment_import_item", entityId: item.id, metadata: { duesPaymentId: payment.id, memberId } });
    return { duesPayment: payment };
  }

  const campaignId = input.campaignId || item.matchedCampaignId;
  const eventId = input.eventId || item.matchedEventId;
  // Foreign-key constraints alone do not enforce tenant ownership.
  if (campaignId) {
    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, organizationId: input.organizationId }, select: { id: true } });
    if (!campaign) throw new Error("Campaign not found in organization");
  }
  if (eventId) {
    const event = await prisma.event.findFirst({ where: { id: eventId, organizationId: input.organizationId }, select: { id: true } });
    if (!event) throw new Error("Event not found in organization");
  }

  const contribution = await prisma.$transaction(async (tx) => {
    const claim = await tx.paymentImportItem.updateMany({
      where: { id: item.id, organizationId: input.organizationId, verificationStatus: "VERIFIED", postedAs: null },
      data: { verificationStatus: "POSTED", postedAs: "CONTRIBUTION" },
    });
    if (claim.count !== 1) throw new Error("Import item has already been posted or is no longer verified");
    const row = await tx.contribution.create({
      data: {
        organizationId: input.organizationId,
        memberId,
        campaignId,
        eventId,
        amount: item.amount,
        contributionDate: item.transactionDate,
        paymentMethod: (methodBySource[item.sourceType] ?? "OTHER") as "ZELLE" | "CASH_APP" | "VENMO" | "PAYPAL" | "STRIPE" | "ACH" | "PAYROLL_CHECKOFF" | "OTHER",
        source: "IMPORT",
        receiptRequested: input.receiptRequested ?? false,
        notes: item.memo,
        createdByUserId: input.actorUserId ?? null,
      },
    });
    await tx.paymentImportItem.update({
      where: { id: item.id },
      data: { verificationStatus: "POSTED", postedAs: "CONTRIBUTION", postedContributionId: row.id, matchedMemberId: memberId, matchedCampaignId: campaignId, matchedEventId: eventId, reviewedByUserId: input.actorUserId ?? null, reviewedAt: new Date() },
    });
    return row;
  });
  await createMemberTimelineEvent({ organizationId: input.organizationId, memberId, eventType: "CONTRIBUTION_RECORDED", title: "Electronic contribution posted", newValue: { importItemId: item.id, contributionId: contribution.id, amount: contribution.amount.toString() }, occurredAt: contribution.contributionDate, createdByUserId: input.actorUserId });
  await createAuditEvent({ organizationId: input.organizationId, actorUserId: input.actorUserId, actorEmail: input.actorEmail, action: "payment_import.post_contribution", entityType: "payment_import_item", entityId: item.id, metadata: { contributionId: contribution.id, memberId } });
  return { contribution };
}
