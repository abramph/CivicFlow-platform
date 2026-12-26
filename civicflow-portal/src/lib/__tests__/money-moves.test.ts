import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { goneCents } from "@/lib/giving/net-gift";
import { type ReturnedGift, giftMoves } from "@/lib/money-moves";

const NJ = "America/New_York";
const event = (amountCents: number, refundedOn: string, more: object = {}) => ({ amountCents, status: "succeeded", providerRefundId: "re_1", refundedOn: new Date(`${refundedOn}T12:00:00.000Z`), failedOn: null, createdAt: new Date(), ...more });
const gift = (more: Partial<ReturnedGift>): ReturnedGift => ({ amount: 100, contributionDate: new Date("2025-12-10T12:00:00.000Z"), refundedAt: null, disputeLostOn: null, refundEvents: [], ...more });

describe("when returned money of a gift counts", () => {
  it.each([
    ["nothing returned", gift({}), []],
    ["cost coverage last", gift({ refundedAmount: 103, refundEvents: [event(5300, "2026-02-01"), event(5000, "2026-01-01")] }), [["2026-01-01", -5000], ["2026-02-01", -5000]]],
    ["part refunded, then the dispute lost", gift({ refundedAmount: 30, providerDisputeStatus: "lost", disputeLostOn: new Date("2026-03-01T12:00:00.000Z"), refundEvents: [event(3000, "2026-01-01")] }), [["2026-01-01", -3000], ["2026-03-01", -7000]]],
    ["refunded, failed, refunded again", gift({ refundedAmount: 100, refundEvents: [event(10000, "2026-01-01", { status: "failed", failedOn: new Date("2026-01-05T12:00:00.000Z") }), event(10000, "2026-02-01")] }), [["2026-01-01", -10000], ["2026-01-05", 10000], ["2026-02-01", -10000]]],
    ["voided", gift({ refundedAmount: 100, voidedAt: new Date(), refundEvents: [event(10000, "2026-01-01")] }), []],
  ])("%s", (_name, row, expected) => {
    const moves = giftMoves(row, NJ);
    expect(moves.map((move) => [move.day, move.cents])).toEqual(expected);
    if (!row.voidedAt) expect(moves.reduce((sum, move) => sum - move.cents, 0)).toBe(goneCents(row));
  });

  it("a request that was never confirmed is no refund", () => {
    expect(giftMoves(gift({ refundEvents: [event(5000, "2026-01-01", { status: "pending", refundedOn: null })] }), NJ)).toEqual([]);
  });
});

it("a total for a period is asked for with a range, never by the date of the payment", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !file.includes("__tests__"));
  const wrong = files.filter((file) => /\b(totalNetGifts|totalNetGiftsBy|receivedDuesCents)\([^;]{0,300}?"(contributionDate|paymentDate)"/.test(readFileSync(path.join("src", file), "utf8").replace(/export async function (totalNetGifts|totalNetGiftsBy|receivedDuesCents)[\s\S]*?\n}\n/g, "")));
  expect(wrong).toEqual([]);
});
