/**
 * How much of a member's record a person gets to see.
 *
 * Three steps: whoever maintains member records (members:write), or was given
 * members:personal:read, sees all of it; whoever may look members up
 * (members:read, such as the treasurer) sees it without birth date, emergency
 * contact, officers' notes and the like; and whoever only reads the books
 * sees the name that belongs to an amount. Dues that depend on age work with
 * the membership category, which the rules set and everyone here may see.
 */
import type { Prisma } from "@prisma/client";
import type { ParsedMemberFilters } from "@/lib/member-filters";
import type { Permission } from "@/lib/rbac";

type Can = (permission: Permission) => boolean;

export const PERSONAL_MEMBER_FIELDS = {
  dateOfBirth: true,
  gender: true,
  emergencyContactName: true,
  emergencyContactPhone: true,
  notes: true,
  statusChangeReason: true,
  smsOptInIP: true,
  whatsappOptInIP: true,
} as const satisfies Prisma.OrgMemberOmit;

const NAME_FIELDS = { id: true, firstName: true, lastName: true, preferredName: true, householdName: true } as const satisfies Prisma.OrgMemberSelect;

export const seesPersonalDetails = (can: Can) => can("members:write") || can("members:personal:read");

/** For `include: { member: … }` on dues, gifts, attendance and messages. */
export function memberInclude(can: Can) {
  if (!can("members:read")) return { select: NAME_FIELDS };
  return seesPersonalDetails(can) ? true : { omit: PERSONAL_MEMBER_FIELDS };
}

/** An imported payment without the payer's address and number, for whoever may not look people up. */
export function visiblePayment<T extends { payerEmail: string | null; payerPhone: string | null }>(row: T, can: Can): T {
  return can("members:read") ? row : { ...row, payerEmail: null, payerPhone: null };
}

/** Attendance without the reason somebody gave for being away: that is for whoever keeps the attendance. */
export function visibleAttendance<T extends { notes: string | null; correctionReason: string | null }>(row: T, can: Can): T {
  return can("attendance:write") ? row : { ...row, notes: null, correctionReason: null };
}

/** Filters that would tell somebody's age or gender by who is in the result. */
export function allowedMemberFilters(filters: ParsedMemberFilters, can: Can): ParsedMemberFilters {
  if (seesPersonalDetails(can)) return filters;
  return { ...filters, gender: "", ageMin: "", ageMax: "", dobStart: "", dobEnd: "", ...(filters.sort === "age" ? { sort: "lastName" } : {}) };
}

const MONEY_EVENT = new Set(["PAYMENT_RECORDED", "CONTRIBUTION_RECORDED"]);
const aboutMoney = (row: { eventType: string; newValue?: unknown }) =>
  MONEY_EVENT.has(row.eventType) || (typeof row.newValue === "object" && row.newValue !== null && ("duesPaymentId" in row.newValue || "duesAdjustmentId" in row.newValue));
const withoutReason = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => !/reason/i.test(key))) : value;

/**
 * Timeline entries without what officers wrote about the person. The old and
 * new values repeat it: ending a membership keeps its reason in both places.
 * Entries about payments and dues stay whole.
 */
export function visibleTimeline<T extends { eventType: string; description: string | null; oldValue?: unknown; newValue?: unknown }>(rows: T[], can: Can): T[] {
  if (seesPersonalDetails(can)) return rows;
  return rows
    .filter((row) => row.eventType !== "MANUAL" && row.eventType !== "NOTE_ADDED")
    .map((row) =>
      aboutMoney(row)
        ? row
        : { ...row, description: null, ...("oldValue" in row ? { oldValue: withoutReason(row.oldValue) } : {}), ...("newValue" in row ? { newValue: withoutReason(row.newValue) } : {}) }
    );
}

/** Compared fields of an import without the personal ones. */
export function withoutPersonalFields<T extends { field: string }>(fields: T[] | null): T[] | null {
  return fields && fields.filter(({ field }) => !(field in PERSONAL_MEMBER_FIELDS));
}

const PRIVATE_NOTE = new Set(["notes", "adminNotes", "resolutionNotes", "decisionNotes", "reason", "rejectionReason", "backgroundCheckStatus"]);

/**
 * An answer without what officers wrote about people: notes, reasons for an
 * exemption or refusal, background checks. For households, volunteers, boards
 * and properties, which finance looks up for dues and payments.
 */
export function withoutPrivateNotes<T>(value: T, can: Can, more: readonly string[] = []): T {
  if (seesPersonalDetails(can)) return value;
  const strip = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(strip);
    // Dates and amounts know how to write themselves; everything else is looked through.
    if (part === null || typeof part !== "object" || typeof (part as { toJSON?: unknown }).toJSON === "function") return part;
    return Object.fromEntries(Object.entries(part).flatMap(([key, entry]) => (PRIVATE_NOTE.has(key) || more.includes(key) ? [] : [[key, strip(entry)]])));
  };
  return strip(value) as T;
}

const FINANCIAL_RESOURCE = /^(dues|contribution|expenditure|payment|receipt|budget|fund|pledge|refund|reimbursement|recurring|report|campaign$|pta_volunteer_(assessment|buyout|payment|pricing))/i;
const PERSONAL_KEY = /email|phone|address|birth|gender|emergency|student|adult|note|member$/i;

function withoutPersonalKeys(value: Prisma.JsonValue): Prisma.JsonValue {
  if (Array.isArray(value)) return value.map(withoutPersonalKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => (entry === undefined || PERSONAL_KEY.test(key) ? [] : [[key, withoutPersonalKeys(entry)]])));
}

/**
 * Audit entries keep who did what to which record and when. Their before and
 * after quote whole records, so only those of the books stay, without the
 * contact and personal details in them. The whole entry, with addresses of
 * computers, takes members:write: members:personal:read is not enough.
 */
export function visibleAuditEvent<T extends { resource: string; action?: string; before: Prisma.JsonValue; after: Prisma.JsonValue; ipAddress: string | null; userAgent: string | null }>(row: T, can: Can): T {
  if (can("members:write")) return row;
  const quoted = (value: Prisma.JsonValue) => (FINANCIAL_RESOURCE.test(row.resource) || row.action?.startsWith("dues.") ? withoutPersonalKeys(value) : null);
  return { ...row, before: quoted(row.before), after: quoted(row.after), ipAddress: null, userAgent: null };
}
