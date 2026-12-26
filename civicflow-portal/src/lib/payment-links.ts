import { cardDuesRefusal } from "@/lib/card-dues";
import { prisma } from "@/lib/prisma";
import type { PaymentLinkType } from "@prisma/client";

/** Finds a still-usable (active, non-expired) payment link matching the given scope. None for dues where they can't be paid online. */
export async function findActivePaymentLink(where: {
  organizationId: string;
  campaignId?: string;
  eventId?: string;
  linkType?: PaymentLinkType;
}) {
  if (where.linkType === "DUES" && (await cardDuesRefusal(where.organizationId))) return null;
  const link = await prisma.paymentLink.findFirst({
    where: { ...where, status: "active" },
    orderBy: { createdAt: "desc" },
  });
  if (!link) return null;
  if (link.expiresAt && link.expiresAt < new Date()) return null;
  return link;
}
