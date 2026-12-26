/**
 * How much of a member's record a person gets to see.
 *
 * Three steps: whoever maintains member records (members:write) sees all of
 * it; whoever may look members up (members:read, such as the treasurer) sees
 * it without birth date, emergency contact, officers' notes and the like; and
 * whoever only reads the books sees the name that belongs to an amount.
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

export const seesPersonalDetails = (can: Can) => can("members:write");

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

/** Timeline entries without what officers wrote about the person. */
export function visibleTimeline<T extends { eventType: string; description: string | null }>(rows: T[], can: Can): T[] {
  if (seesPersonalDetails(can)) return rows;
  return rows.filter((row) => row.eventType !== "MANUAL").map((row) => ({ ...row, description: null }));
}

const FINANCIAL_RESOURCE = /^(dues|contribution|expenditure|payment|receipt|budget|fund|pledge|refund|reimbursement|recurring|report|campaign$)/i;
const PERSONAL_KEY = /email|phone|address|birth|gender|emergency|student|adult|note|member$/i;

function withoutPersonalKeys(value: Prisma.JsonValue): Prisma.JsonValue {
  if (Array.isArray(value)) return value.map(withoutPersonalKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => (entry === undefined || PERSONAL_KEY.test(key) ? [] : [[key, withoutPersonalKeys(entry)]])));
}

/**
 * Audit entries keep who did what to which record and when. Their before and
 * after quote whole records, so only those of the books stay, without the
 * contact and personal details in them.
 */
export function visibleAuditEvent<T extends { resource: string; before: Prisma.JsonValue; after: Prisma.JsonValue; ipAddress: string | null; userAgent: string | null }>(row: T, can: Can): T {
  if (seesPersonalDetails(can)) return row;
  const quoted = (value: Prisma.JsonValue) => (FINANCIAL_RESOURCE.test(row.resource) ? withoutPersonalKeys(value) : null);
  return { ...row, before: quoted(row.before), after: quoted(row.after), ipAddress: null, userAgent: null };
}
