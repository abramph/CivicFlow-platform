import { beforeEach, describe, expect, it, vi } from "vitest";

const orgMemberFindFirst = vi.fn();
const orgMemberFindMany = vi.fn().mockResolvedValue([]);
const paymentImportItemFindFirst = vi.fn();
const paymentImportItemUpdate = vi.fn();
const paymentImportItemUpdateMany = vi.fn();
const duesChargeFindFirst = vi.fn();
const duesChargeUpdate = vi.fn();
const duesPaymentCreate = vi.fn();
const contributionCreate = vi.fn();
const campaignFindFirst = vi.fn();
const eventFindFirst = vi.fn();

let lastCharge: unknown = null;
const openCharge = () => ({ status: "PENDING", adjustments: [], dueDate: new Date("2026-07-31T12:00:00Z"), ...(lastCharge as object) });
vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgSettings: { findUnique: async () => ({ timezone: "America/New_York" }) },
    orgMember: {
      findFirst: (...args: unknown[]) => orgMemberFindFirst(...args),
      findMany: (...args: unknown[]) => orgMemberFindMany(...args),
    },
    paymentImportItem: {
      findFirst: (...args: unknown[]) => paymentImportItemFindFirst(...args),
      update: (...args: unknown[]) => paymentImportItemUpdate(...args),
      updateMany: (...args: unknown[]) => paymentImportItemUpdateMany(...args),
    },
    duesCharge: {
      findFirst: async (...args: unknown[]) => (lastCharge = await duesChargeFindFirst(...args)),
      update: (...args: unknown[]) => duesChargeUpdate(...args),
    },
    duesPayment: { create: (...args: unknown[]) => duesPaymentCreate(...args) },
    contribution: { create: (...args: unknown[]) => contributionCreate(...args) },
    campaign: { findFirst: (...args: unknown[]) => campaignFindFirst(...args) },
    event: { findFirst: (...args: unknown[]) => eventFindFirst(...args) },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        duesPayment: { create: (...args: unknown[]) => duesPaymentCreate(...args) },
        $executeRaw: async () => 0,
        duesPaymentAllocation: { create: async () => ({}) },
        // Fault 7: the charge is locked and read again inside the transaction.
        $queryRaw: async () => (lastCharge ? [{ id: (lastCharge as { id: string }).id }] : []),
        duesCharge: { findFirst: async () => openCharge(), findMany: async () => [openCharge()], update: (...args: unknown[]) => duesChargeUpdate(...args) },
        paymentImportItem: { update: (...args: unknown[]) => paymentImportItemUpdate(...args), updateMany: (...args: unknown[]) => paymentImportItemUpdateMany(...args) },
        contribution: { create: (...args: unknown[]) => contributionCreate(...args) },
      }),
  },
}));

vi.mock("@/lib/organization-time", () => ({ getOrganizationTimeZone: async () => "America/New_York" }));
vi.mock("@/lib/audit", () => ({ createAuditEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/member-timeline", () => ({ createMemberTimelineEvent: vi.fn().mockResolvedValue(undefined) }));

import { buildPaymentImportItemData, parsePaymentCsv, postPaymentImportItem } from "@/lib/payment-reconciliation";

describe("payment-reconciliation — PAYROLL_CHECKOFF (Union thin-vertical financial adaptation)", () => {
  beforeEach(() => {
    orgMemberFindFirst.mockReset();
    paymentImportItemFindFirst.mockReset();
    paymentImportItemUpdate.mockReset();
    paymentImportItemUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    campaignFindFirst.mockReset();
    eventFindFirst.mockReset();
    duesChargeFindFirst.mockReset();
    duesChargeUpdate.mockReset().mockResolvedValue({ amountPaid: 45, amountDue: 45 });
    duesPaymentCreate.mockReset();
    contributionCreate.mockReset();
  });

  describe("buildPaymentImportItemData", () => {
    it("accepts PAYROLL_CHECKOFF as a valid sourceType and maps a payroll-checkoff CSV row correctly", async () => {
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1" });
      const row = { "Payer Email": "member1@local408.example", Amount: "$45.00", "Transaction ID": "CHECKOFF-2026-07-P1-001", Memo: "July payroll checkoff" };
      const data = await buildPaymentImportItemData("org-1", "PAYROLL_CHECKOFF", row);

      expect(data.sourceType).toBe("PAYROLL_CHECKOFF");
      expect(data.amount).toBe(45);
      expect(data.externalTransactionId).toBe("CHECKOFF-2026-07-P1-001");
      expect(data.matchedMemberId).toBe("member-1");
    });

    it("never uses a malformed payer email to match a member, but still preserves the raw text for human review", async () => {
      const row = { "Payer Email": "not-an-email", Amount: "$45.00", "Transaction ID": "CHECKOFF-2026-07-P1-002" };
      const data = await buildPaymentImportItemData("org-1", "PAYROLL_CHECKOFF", row);

      expect(orgMemberFindFirst).not.toHaveBeenCalled();
      expect(data.matchedMemberId).toBeNull();
      expect(data.payerEmail).toBe("not-an-email");
    });
  });

  describe("postPaymentImportItem — DUES_PAYMENT path", () => {
    it("posts a checkoff-sourced item as a DuesPayment with method PAYROLL_CHECKOFF (never a raw enum leak, never a different method)", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce({
        id: "item-1",
        organizationId: "org-1",
        sourceType: "PAYROLL_CHECKOFF",
        verificationStatus: "VERIFIED",
        postedAs: null,
        amount: 45,
        transactionDate: new Date("2026-07-15"),
        externalTransactionId: "CHECKOFF-1",
        memo: "July checkoff",
        matchedMemberId: "member-1",
      });
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesChargeFindFirst.mockResolvedValueOnce({
        id: "charge-1",
        duesAccountId: "account-1",
        amountPaid: 0,
        amountDue: 45,
      });
      duesPaymentCreate.mockResolvedValueOnce({ id: "payment-1", amount: 45, paymentDate: new Date("2026-07-15") });

      const result = await postPaymentImportItem({
        organizationId: "org-1",
        itemId: "item-1",
        postedAs: "DUES_PAYMENT",
        duesChargeId: "charge-1",
      });

      expect(duesPaymentCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ method: "PAYROLL_CHECKOFF" }) })
      );
      expect(result.duesPayment).toEqual({ id: "payment-1", amount: 45, paymentDate: new Date("2026-07-15") });
    });

    it("updates the dues charge balance correctly and marks it PAID when the checkoff amount covers the full charge", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce({
        id: "item-1", organizationId: "org-1", sourceType: "PAYROLL_CHECKOFF", verificationStatus: "VERIFIED",
        postedAs: null, amount: 45, transactionDate: new Date(), externalTransactionId: "CHECKOFF-1", memo: null, matchedMemberId: "member-1",
      });
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesChargeFindFirst.mockResolvedValueOnce({ id: "charge-1", duesAccountId: "account-1", amountPaid: 0, amountDue: 45 });
      duesPaymentCreate.mockResolvedValueOnce({ id: "payment-1", amount: 45, paymentDate: new Date() });

      await postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT", duesChargeId: "charge-1" });

      // Fault 7: the balance is read again under a lock, then written with its status.
      expect(duesChargeUpdate).toHaveBeenCalledWith({
        where: { id: "charge-1" },
        data: { amountPaid: 45, status: "PAID" },
      });
    });

    it("marks the charge PARTIAL when the checkoff amount only partially covers it", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce({
        id: "item-1", organizationId: "org-1", sourceType: "PAYROLL_CHECKOFF", verificationStatus: "VERIFIED",
        postedAs: null, amount: 20, transactionDate: new Date(), externalTransactionId: "CHECKOFF-1", memo: null, matchedMemberId: "member-1",
      });
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesChargeFindFirst.mockResolvedValueOnce({ id: "charge-1", duesAccountId: "account-1", amountPaid: 0, amountDue: 45 });
      duesPaymentCreate.mockResolvedValueOnce({ id: "payment-1", amount: 20, paymentDate: new Date() });
      duesChargeUpdate.mockResolvedValueOnce({ amountPaid: 20, amountDue: 45 });

      await postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT", duesChargeId: "charge-1" });

      // Fault 7: the balance is read again under a lock, then written with its status.
      expect(duesChargeUpdate).toHaveBeenCalledWith({
        where: { id: "charge-1" },
        data: { amountPaid: 20, status: "PARTIAL" },
      });
    });

    it("never resolves the member or the import item outside the caller's own organization (cross-tenant isolation)", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(null);
      await expect(
        postPaymentImportItem({ organizationId: "org-1", itemId: "item-from-other-org", postedAs: "DUES_PAYMENT" })
      ).rejects.toThrow("Import item not found");

      expect(paymentImportItemFindFirst).toHaveBeenCalledWith({
        where: { id: "item-from-other-org", organizationId: "org-1" },
      });
    });
  });

  describe("atomic posting and tenant checks", () => {
    const item = {
      id: "item-1", organizationId: "org-1", sourceType: "PAYROLL_CHECKOFF",
      verificationStatus: "VERIFIED", postedAs: null, amount: 45,
      transactionDate: new Date("2026-07-15"), matchedMemberId: "member-1",
    };
    it("refuses duplicate posting before creating a payment", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      paymentImportItemUpdateMany.mockResolvedValueOnce({ count: 0 });
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT" }))
        .rejects.toThrow("already been posted");
      expect(duesPaymentCreate).not.toHaveBeenCalled();
    });
    it("rejects a foreign-organization campaign before creating a contribution", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      campaignFindFirst.mockResolvedValueOnce(null);
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "CONTRIBUTION", campaignId: "foreign-campaign" }))
        .rejects.toThrow("Campaign not found in organization");
      expect(campaignFindFirst).toHaveBeenCalledWith({ where: { id: "foreign-campaign", organizationId: "org-1" }, select: { id: true } });
      expect(contributionCreate).not.toHaveBeenCalled();
    });
    it("rejects a foreign-organization event before claiming the item or creating a contribution", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      eventFindFirst.mockResolvedValueOnce(null);
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "CONTRIBUTION", eventId: "foreign-event" }))
        .rejects.toThrow("Event not found in organization");
      expect(eventFindFirst).toHaveBeenCalledWith({ where: { id: "foreign-event", organizationId: "org-1" }, select: { id: true } });
      expect(paymentImportItemUpdateMany).not.toHaveBeenCalled();
      expect(contributionCreate).not.toHaveBeenCalled();
    });
    it("validates a campaign previously stored on the item, not only one supplied in the request", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce({ ...item, matchedCampaignId: "stored-foreign-campaign" });
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      campaignFindFirst.mockResolvedValueOnce(null);
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "CONTRIBUTION" }))
        .rejects.toThrow("Campaign not found in organization");
      expect(contributionCreate).not.toHaveBeenCalled();
    });
    it("rejects a dues charge that is not this member's charge in the organization instead of posting unallocated", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesChargeFindFirst.mockResolvedValueOnce(null);
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT", duesChargeId: "foreign-charge" }))
        .rejects.toThrow("Dues charge not found");
      expect(duesChargeFindFirst).toHaveBeenCalledWith({ where: { id: "foreign-charge", organizationId: "org-1", memberId: "member-1" } });
      expect(paymentImportItemUpdateMany).not.toHaveBeenCalled();
      expect(duesPaymentCreate).not.toHaveBeenCalled();
    });
    it("claims the item conditionally (still VERIFIED, not yet posted, same organization) before creating the payment", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesPaymentCreate.mockResolvedValueOnce({ id: "payment-1", amount: 45, paymentDate: new Date() });
      await postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT" });
      expect(paymentImportItemUpdateMany).toHaveBeenCalledWith({
        where: { id: "item-1", organizationId: "org-1", verificationStatus: "VERIFIED", postedAs: null },
        data: { verificationStatus: "POSTED", postedAs: "DUES_PAYMENT" },
      });
      expect(paymentImportItemUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(duesPaymentCreate.mock.invocationCallOrder[0]);
    });
    it("refuses a duplicate contribution post before creating a contribution", async () => {
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      paymentImportItemUpdateMany.mockResolvedValueOnce({ count: 0 });
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "CONTRIBUTION" }))
        .rejects.toThrow("already been posted");
      expect(contributionCreate).not.toHaveBeenCalled();
    });
    it("writes no timeline or audit event when the transaction fails", async () => {
      const { createAuditEvent } = await import("@/lib/audit");
      const { createMemberTimelineEvent } = await import("@/lib/member-timeline");
      vi.mocked(createAuditEvent).mockClear();
      vi.mocked(createMemberTimelineEvent).mockClear();
      paymentImportItemFindFirst.mockResolvedValueOnce(item);
      orgMemberFindFirst.mockResolvedValueOnce({ id: "member-1", organizationId: "org-1" });
      duesChargeFindFirst.mockResolvedValueOnce({ id: "charge-1", duesAccountId: "account-1", amountPaid: 0, amountDue: 45 });
      duesPaymentCreate.mockResolvedValueOnce({ id: "payment-1", amount: 45, paymentDate: new Date() });
      duesChargeUpdate.mockReset().mockRejectedValueOnce(new Error("db failure"));
      await expect(postPaymentImportItem({ organizationId: "org-1", itemId: "item-1", postedAs: "DUES_PAYMENT", duesChargeId: "charge-1" }))
        .rejects.toThrow("db failure");
      expect(paymentImportItemUpdate).not.toHaveBeenCalled();
      expect(createMemberTimelineEvent).not.toHaveBeenCalled();
      expect(createAuditEvent).not.toHaveBeenCalled();
    });
  });

  describe("parsePaymentCsv — fictional payroll-checkoff remittance file", () => {
    it("refuses files with too many rows or columns", () => {
      expect(parsePaymentCsv("amount\n" + "1\n".repeat(5000))).toHaveLength(5000);
      expect(() => parsePaymentCsv("amount\n" + "1\n".repeat(5001))).toThrow("too many payments");
      expect(() => parsePaymentCsv("a,".repeat(100) + "b\n1")).toThrow("too many columns");
    });

    it("parses a realistic multi-row employer checkoff CSV into matchable rows", () => {
      const csv = [
        "Payer Email,Amount,Transaction ID,Memo",
        "president@local408.example,45.00,CHECKOFF-2026-07-001,July payroll checkoff",
        "member2@local408.example,45.00,CHECKOFF-2026-07-002,July payroll checkoff",
      ].join("\n");
      const rows = parsePaymentCsv(csv);
      expect(rows).toHaveLength(2);
      expect(rows[0]["Transaction ID"]).toBe("CHECKOFF-2026-07-001");
    });
  });
});
