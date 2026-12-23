export { formatDate, formatDateTime, formatMomentDate } from "@/lib/calendar-dates";

export function formatCurrency(value: unknown, currency = "USD") {
  const amount =
    typeof value === "bigint"
      ? Number(value)
      : typeof value === "number"
        ? value
        : Number(value ?? 0);

  const safeAmount = Number.isFinite(amount) ? amount : 0;

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safeAmount);
}

function toDate(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A moment in a named time zone, with the zone shown. For times people plan
 *  around (a scheduled send), where the server's own zone would mislead. */
export function formatDateTimeInZone(value: Date | string | null | undefined, timeZone: string, fallback = "Not recorded") {
  const date = toDate(value);
  if (!date) return fallback;
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(date);
  }
}

export function formatEnumLabel(value: string | null | undefined, fallback = "Not set") {
  const text = String(value ?? "").trim();
  if (!text) return fallback;

  return text
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function formatPersonName(person: {
  firstName: string;
  lastName: string;
  preferredName?: string | null;
}) {
  const first = String(person.preferredName ?? "").trim() || String(person.firstName).trim();
  const last = String(person.lastName).trim();
  return [first, last].filter(Boolean).join(" ");
}

export function formatText(value: string | null | undefined, fallback = "—") {
  const text = String(value ?? "").trim();
  return text || fallback;
}
