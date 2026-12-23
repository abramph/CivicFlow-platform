import { describe, expect, it } from "vitest";
import { disputeShown, goneCents, netGift, refundShown, sumNetGifts } from "@/lib/giving/net-gift";

describe("what a gift is worth after refunds", () => {
  it.each([
    ["nothing returned", { amount: "100.00", refundedAmount: null }, 100],
    ["part refunded", { amount: "100.00", refundedAmount: "40.10" }, 59.9],
    ["refunded with the cost coverage on top", { amount: 100, refundedAmount: 103 }, 0],
    ["dispute lost", { amount: 20, providerDisputeStatus: "lost" }, 0],
    ["dispute still open", { amount: 20, providerDisputeStatus: "needs_response" }, 20],
    ["dispute won", { amount: 20, providerDisputeStatus: "won" }, 20],
    ["voided", { amount: 20, voidedAt: new Date() }, 0],
  ])("%s", (_name, gift, net) => expect(netGift(gift)).toBe(net));

  it("sums in cents, each gift on its own", () => {
    expect(sumNetGifts([{ amount: 0.1 }, { amount: 0.2 }, { amount: 100, refundedAmount: 103 }])).toBe(0.3);
    expect(goneCents({ amount: 100, refundedAmount: 103 })).toBe(10_000);
  });

  it("says what to show beside a gift", () => {
    expect(refundShown({ refundedAmount: "103.00" })).toBe(103);
    expect(refundShown({ refundedAmount: null })).toBeNull();
    expect([null, "won", "warning_closed", "lost", "under_review"].map(disputeShown)).toEqual([null, null, null, "lost", "open"]);
  });
});
