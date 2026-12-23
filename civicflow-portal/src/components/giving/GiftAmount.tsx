import { formatCurrency } from "@/lib/formatting";
import { type GiftMoney, disputeShown, refundShown } from "@/lib/giving/net-gift";

/** One gift in a list: the amount as given, and beside it what became of the money. Totals are net. */
export function GiftAmount({ gift }: { gift: GiftMoney }) {
  const refunded = refundShown(gift);
  const dispute = disputeShown(gift.providerDisputeStatus);
  const notes = [
    ...(gift.voidedAt ? ["void"] : []),
    ...(refunded !== null ? [`${formatCurrency(refunded)} refunded`] : []),
    ...(dispute ? [dispute === "lost" ? "dispute lost" : "disputed"] : []),
  ];
  return (
    <>
      {formatCurrency(Number(gift.amount))}
      {notes.length > 0 ? <span className="ml-1 text-xs font-normal text-red-700">({notes.join(", ")})</span> : null}
    </>
  );
}
