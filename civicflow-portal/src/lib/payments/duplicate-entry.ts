import type { Prisma } from "@prisma/client";

/**
 * Protection against recording the same hand-entered payment twice: a second
 * press after a slow or lost answer, or the same form sent from two devices.
 *
 * The caller takes entryLock() inside its transaction, then looks for the same
 * entry, then creates. Two requests for the same person therefore run one after
 * the other, and the second one finds the first.
 *
 * The same rule as the volunteer-hours repair: the same entry again within a
 * few minutes is refused, and a different payment with the same figures can
 * still be recorded by giving it its own reference.
 */
export const SAME_ENTRY_WINDOW_MS = 10 * 60 * 1000;

export const SAME_ENTRY_MESSAGE =
  "This payment was already recorded a few minutes ago. If this is a separate payment, give it its own reference number.";

export const SAME_REFERENCE_MESSAGE =
  "A payment with this reference is already recorded for this person. Check the payment list; if this is a different payment, correct the reference.";

/** Serialises entries that share a key until the transaction ends. */
export async function entryLock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export function recentEntryCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - SAME_ENTRY_WINDOW_MS);
}

/** Reference as officers type it: case and spaces don't make it different. */
export function normalizeReference(reference: string | null | undefined): string | null {
  const value = (reference ?? "").trim().replace(/\s+/g, " ");
  return value ? value : null;
}
