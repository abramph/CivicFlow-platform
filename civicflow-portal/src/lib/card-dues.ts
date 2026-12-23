import { isCardDuesEnabled } from "@/lib/env";
import { FinanceError } from "@/lib/finance-errors";
import { prisma } from "@/lib/prisma";

/**
 * Dues can be paid by card only where the whole way back works too. PTA dues
 * are paid by cash or check: a card payment there can't yet be matched to the
 * household's charge. CARD_DUES_ENABLED=false says the same for everybody.
 * Money that still arrives from an older checkout is recorded as before; only
 * starting a new one is refused.
 */
export const CARD_DUES_REFUSED = "Dues can't be paid online here. Please pay by cash or check, and ask an officer if you're not sure where to bring it.";

export async function cardDuesRefusal(organizationId: string): Promise<string | null> {
  if (!isCardDuesEnabled()) return CARD_DUES_REFUSED;
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { primaryVertical: true } });
  return organization?.primaryVertical === "PTA" ? CARD_DUES_REFUSED : null;
}

/** Call before anything is created in Stripe. */
export async function assertCardDuesAllowed(organizationId: string): Promise<void> {
  const refusal = await cardDuesRefusal(organizationId);
  if (refusal) throw new FinanceError(refusal, 409);
}
