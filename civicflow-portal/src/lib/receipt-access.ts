import type { ContributionReceipt, Prisma } from "@prisma/client";
import { currentEmailAddresses, sendToAll } from "@/lib/household-recipients";
import { prisma } from "@/lib/prisma";
import { getServerEnv } from "@/lib/env";
import { sendReceiptEmail } from "@/lib/mail";
import { formatCurrency, formatDate } from "@/lib/formatting";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { giftMoneySelect, refundShown } from "@/lib/giving/net-gift";

/**
 * Who may be given a contribution receipt. Every path that e-mails a receipt
 * or opens its file for a member goes through here.
 *
 * A receipt belongs to one member: the one named on it, who must still be the
 * member the contribution is credited to (a later correction can move the gift
 * to someone else, or to nobody on the roster). Sharing a household, an organization or an e-mail domain
 * gives no right to it.
 */

const ownedBy = (organizationId: string, member: { id: string; userId: string | null }) => ({
  organizationId,
  memberId: member.id,
  voidedAt: null,
  member: { organizationId },
  contribution: {
    organizationId,
    voidedAt: null,
    OR: [
      { memberId: member.id },
      // Older gifts name no member. The receipt decides, unless the gift
      // carries someone's name, address or account, or was credited anew since.
      {
        memberId: null,
        guestEmail: null,
        OR: [{ contributorUserId: null, contributorName: null }, ...(member.userId ? [{ contributorUserId: member.userId }] : [])],
        adjustments: { none: { kind: "ATTRIBUTION_CORRECTION" as const } },
      },
    ],
  },
});

/** The receipts shown with a contribution: none without the right to read them. */
export const receiptsOfContribution = (canReadReceipts: boolean) =>
  ({
    where: canReadReceipts ? {} : { id: { in: [] as string[] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, receiptNumber: true, deliveryStatus: true, deliveredAt: true, createdAt: true },
  }) satisfies Prisma.Contribution$receiptsArgs;

/** Only files this organization's receipts are stored under can be opened. */
export function receiptFileKey(receipt: Pick<ContributionReceipt, "organizationId" | "metadata">): string | null {
  const metadata = receipt.metadata;
  const key = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata.fileKey : null;
  return typeof key === "string" && key.startsWith(`receipts/${receipt.organizationId}/`) ? key : null;
}

export async function findOwnReceipt(organizationId: string, memberId: string, receiptId: string) {
  const member = await prisma.orgMember.findFirst({ where: { id: memberId, organizationId }, select: { id: true, userId: true } });
  if (!member) return null;
  return prisma.contributionReceipt.findFirst({ where: { id: receiptId, ...ownedBy(organizationId, member) } });
}

export type ReceiptDelivery =
  | { ok: true; receiptId: string; /** False when nothing was e-mailed: a dry run, or sending is switched off. */ sent: boolean }
  | { ok: false; reason: "no_member" | "no_email" | "recipient_not_owner" | "no_receipt" };

const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * E-mails a member their own receipt (the newest one, or the one named), and
 * only to the address on that member's record. The e-mail links to a page that
 * checks who is signed in; it never carries a link that opens the file by
 * itself. Members who can't sign in get the details and no link.
 */
export async function sendReceiptToOwner(input: {
  organizationId: string;
  memberId: string | null;
  receiptId?: string;
  /** An address someone asked for. Anything but the member's own is refused. */
  requestedEmail?: string | null;
  /** Sent again on request, not when the receipt was issued. */
  reminder?: boolean;
  /** Check only, send nothing. */
  dryRun?: boolean;
}): Promise<ReceiptDelivery> {
  if (!input.memberId) return { ok: false, reason: "no_member" };
  const member = await prisma.orgMember.findFirst({
    where: { id: input.memberId, organizationId: input.organizationId },
    select: { id: true, email: true, userId: true, firstName: true, lastName: true },
  });
  if (!member) return { ok: false, reason: "no_member" };
  // A family's receipts go to its current adults, not to the address once
  // copied onto the shared record.
  const { addresses } = await currentEmailAddresses(input.organizationId, [member], { required: true });
  let recipients = addresses.get(member.id) ?? [];
  if (recipients.length === 0) return { ok: false, reason: "no_email" };
  const requested = input.requestedEmail?.trim();
  if (requested && !(member.email && sameAddress(requested, member.email))) {
    recipients = recipients.filter((address) => sameAddress(address, requested));
    if (recipients.length === 0) return { ok: false, reason: "recipient_not_owner" };
  }

  const receipt = await prisma.contributionReceipt.findFirst({
    where: { ...(input.receiptId ? { id: input.receiptId } : {}), ...ownedBy(input.organizationId, member) },
    orderBy: { createdAt: "desc" },
    include: {
      contribution: { select: { ...giftMoneySelect, contributionDate: true } },
      organization: { select: { name: true, email: true, phone: true } },
    },
  });
  if (!receipt) return { ok: false, reason: "no_receipt" };

  let sent = false;
  if (!input.dryRun) {
    const refunded = refundShown(receipt.contribution);
    // The same condition the link itself checks.
    const canSignIn =
      member.userId && receiptFileKey(receipt)
        ? await prisma.organizationMembership.findFirst({
            where: { userId: member.userId, organizationId: input.organizationId, status: "active" },
            select: { id: true },
          })
        : null;
    const message = {
      organizationName: receipt.organization.name,
      organizationContact: receipt.organization.email || receipt.organization.phone,
      memberName: `${member.firstName} ${member.lastName}`,
      receiptNumber: receipt.receiptNumber,
      date: formatDate(receipt.contribution.contributionDate, await getOrganizationTimeZone(input.organizationId), "", { dateStyle: "long" }),
      reminder: input.reminder,
      ...(canSignIn
        ? { downloadUrl: `${getServerEnv().NEXTAUTH_URL.replace(/\/+$/, "")}/api/member-portal/receipts/${receipt.id}/download` }
        : { amount: `${formatCurrency(receipt.contribution.amount)}${refunded !== null ? ` (${formatCurrency(refunded)} refunded)` : ""}` }),
    };
    sent = await sendToAll(recipients, (to) => sendReceiptEmail({ to, ...message }));
    if (sent) {
      await prisma.contributionReceipt.update({ where: { id: receipt.id }, data: { deliveryStatus: "SENT", deliveredAt: new Date(), errorMessage: null } });
    }
  }
  return { ok: true, receiptId: receipt.id, sent };
}

export const RECEIPT_REFUSALS: Record<Extract<ReceiptDelivery, { ok: false }>["reason"], string> = {
  no_member: "Choose the member whose receipt should be sent.",
  no_email: "This member has no e-mail address on record.",
  recipient_not_owner: "A receipt can only be sent to the member's own e-mail address.",
  no_receipt: "This member has no receipt to send.",
};
