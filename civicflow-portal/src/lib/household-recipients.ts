import { prisma } from "@/lib/prisma";
import { normalizeToE164 } from "@/lib/phone";
import { ENDED_STATUSES, HOUSEHOLD_BILLING_LAST_NAME, findEndedPeople } from "@/lib/member-standing";

/**
 * Who in a family is written to.
 *
 * A PTA household has one shared billing record (an OrgMember). The address
 * and phone on that record were copied once from whoever was the primary
 * contact at the time, and may belong to a parent who has since been removed.
 * They are therefore never used for sending. The recipients are the adults the
 * household has at the moment of sending: every one of them, except people
 * whose own membership has ended. An adult who switched e-mail or push off on
 * their own member record is left out of that channel.
 */

export interface HouseholdAdultContact {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  userId: string | null;
  wantsEmail: boolean;
  wantsPush: boolean;
}

/**
 * The current adults per billing record. A record that belongs to a household
 * is always in the result, with an empty list when nobody may be written to
 * (inactive or deleted household, no adults). A record missing from the result
 * is an ordinary member.
 */
export async function loadHouseholdContacts(organizationId: string, memberIds: string[]): Promise<Map<string, HouseholdAdultContact[]>> {
  const result = new Map<string, HouseholdAdultContact[]>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return result;

  const records = await prisma.orgMember.findMany({
    where: {
      organizationId,
      id: { in: ids },
      OR: [{ ptaHouseholdBilling: { isNot: null } }, { lastName: HOUSEHOLD_BILLING_LAST_NAME }],
    },
    select: {
      id: true,
      ptaHouseholdBilling: {
        select: {
          status: true,
          adults: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { id: true, name: true, email: true, phone: true, userId: true },
          },
        },
      },
    },
  });
  if (records.length === 0) return result;

  const adults = records.flatMap((record) =>
    record.ptaHouseholdBilling?.status === "ACTIVE" ? record.ptaHouseholdBilling.adults.map((adult) => ({ ...adult, billingId: record.id })) : []
  );
  const ended = await findEndedPeople(organizationId, adults);
  const userIds = adults.map((adult) => adult.userId).filter((id): id is string => Boolean(id));
  const ownRecords = userIds.length
    ? await prisma.orgMember.findMany({
        where: { organizationId, userId: { in: userIds }, membershipStatus: { notIn: [...ENDED_STATUSES] } },
        select: { userId: true, commsEmailEnabled: true, commsPushEnabled: true, requiredNoticesOnly: true },
      })
    : [];
  const ownByUserId = new Map(ownRecords.map((record) => [record.userId, record]));

  for (const record of records) result.set(record.id, []);
  adults.forEach((adult, index) => {
    if (ended.has(index)) return;
    const own = adult.userId ? ownByUserId.get(adult.userId) : undefined;
    result.get(adult.billingId)!.push({
      id: adult.id,
      name: adult.name,
      email: adult.email?.trim() || null,
      phone: adult.phone?.trim() || null,
      userId: adult.userId,
      wantsEmail: own?.commsEmailEnabled ?? true,
      wantsPush: own ? own.commsPushEnabled && !own.requiredNoticesOnly : true,
    });
  });
  return result;
}

/** Each address once, also when two adults share one. */
export function emailAddressesOf(adults: HouseholdAdultContact[], options: { required?: boolean } = {}): string[] {
  const byKey = new Map<string, string>();
  for (const adult of adults) {
    if (!adult.email || (!options.required && !adult.wantsEmail)) continue;
    const key = adult.email.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, adult.email);
  }
  return [...byKey.values()];
}

/**
 * The addresses to use for messages to these members, right now. Ordinary
 * members: the address on their record. Households: every current adult.
 * `required` ignores a personal opt-out, for notices about the member's own
 * payment.
 */
export async function currentEmailAddresses(
  organizationId: string,
  members: { id: string; email: string | null }[],
  options: { required?: boolean } = {}
): Promise<{ addresses: Map<string, string[]>; households: Map<string, HouseholdAdultContact[]> }> {
  const households = await loadHouseholdContacts(organizationId, members.map((member) => member.id));
  const addresses = new Map(
    members.map((member): [string, string[]] => {
      const adults = households.get(member.id);
      if (adults) return [member.id, emailAddressesOf(adults, options)];
      return [member.id, member.email?.trim() ? [member.email.trim()] : []];
    })
  );
  return { addresses, households };
}

/** Whether a number on a household's shared record still belongs to one of its adults. Always true for ordinary members. */
export async function phoneBelongsToCurrentContact(organizationId: string, memberId: string, phone: string): Promise<boolean> {
  const adults = (await loadHouseholdContacts(organizationId, [memberId])).get(memberId);
  if (!adults) return true;
  const wanted = normalizeToE164(phone);
  return Boolean(wanted) && adults.some((adult) => adult.phone && normalizeToE164(adult.phone) === wanted);
}

/**
 * One e-mail per address. True when at least one really left. Throws only when
 * every address failed: a retry would repeat it for those who already have it.
 */
export async function sendToAll(addresses: string[], send: (to: string) => Promise<{ sent: boolean } | undefined>): Promise<boolean> {
  const results = await Promise.allSettled(addresses.map(send));
  if (results.some((result) => result.status === "fulfilled" && result.value?.sent)) return true;
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return false;
}
