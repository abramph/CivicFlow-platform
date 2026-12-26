import { beforeEach, describe, expect, it, vi } from "vitest";

const findUniqueUser = vi.fn();
const updateUser = vi.fn().mockResolvedValue({ id: "user-1" });
const findManyOrganizationMembership = vi.fn();
const countOrganizationMembership = vi.fn();
const deleteManyOrganizationMembership = vi.fn().mockResolvedValue({ count: 0 });
const deleteManyMfaChallengeToken = vi.fn().mockResolvedValue({ count: 0 });
const deleteManyAccountVerificationToken = vi.fn().mockResolvedValue({ count: 0 });
const deleteManyMobileDeviceToken = vi.fn().mockResolvedValue({ count: 0 });
const deleteManySavedFilter = vi.fn().mockResolvedValue({ count: 0 });
const deleteManyPlatformAccess = vi.fn().mockResolvedValue({ count: 0 });
const updateManyOrgMember = vi.fn().mockResolvedValue({ count: 0 });
const updateManyPtaHouseholdAdult = vi.fn().mockResolvedValue({ count: 0 });

const txClient = {
  $queryRaw: vi.fn().mockResolvedValue([]),
  organizationMembership: {
    findMany: (...a: unknown[]) => findManyOrganizationMembership(...a),
    count: (...a: unknown[]) => countOrganizationMembership(...a),
    deleteMany: (...a: unknown[]) => deleteManyOrganizationMembership(...a),
  },
  mfaChallengeToken: { deleteMany: (...a: unknown[]) => deleteManyMfaChallengeToken(...a) },
  accountVerificationToken: { deleteMany: (...a: unknown[]) => deleteManyAccountVerificationToken(...a) },
  mobileDeviceToken: { deleteMany: (...a: unknown[]) => deleteManyMobileDeviceToken(...a) },
  savedFilter: { deleteMany: (...a: unknown[]) => deleteManySavedFilter(...a) },
  platformAccess: { deleteMany: (...a: unknown[]) => deleteManyPlatformAccess(...a) },
  orgMember: { updateMany: (...a: unknown[]) => updateManyOrgMember(...a) },
  ptaHouseholdAdult: { updateMany: (...a: unknown[]) => updateManyPtaHouseholdAdult(...a) },
  user: { update: (...a: unknown[]) => updateUser(...a) },
};
const transaction = vi.fn((fn: (tx: typeof txClient) => unknown) => fn(txClient));

const upsertDeletionReview = vi.fn(async (args: { create: { userId: string } }) => ({ id: "rev-1", attempts: 1, userId: args.create.userId }));
const updateManyDeletionReview = vi.fn(async () => ({ count: 0 }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    accountDeletionReview: {
      upsert: (...args: unknown[]) => upsertDeletionReview(...(args as [{ create: { userId: string } }])),
      updateMany: (...args: unknown[]) => updateManyDeletionReview(...(args as [])),
    },
    user: { findUnique: (...args: unknown[]) => findUniqueUser(...args) },
    organizationMembership: {
      findMany: (...args: unknown[]) => findManyOrganizationMembership(...args),
      count: (...args: unknown[]) => countOrganizationMembership(...args),
    },
    $transaction: (...args: Parameters<typeof transaction>) => transaction(...args),
  },
}));

const cancelRecurringGiftsForAccountDeletion = vi.fn();
const listRecurringGiftsAffectedByDeletion = vi.fn();
vi.mock("@/lib/giving/recurring-account-deletion", () => ({
  cancelRecurringGiftsForAccountDeletion: (...a: unknown[]) => cancelRecurringGiftsForAccountDeletion(...a),
  listRecurringGiftsAffectedByDeletion: (...a: unknown[]) => listRecurringGiftsAffectedByDeletion(...a),
}));

import {
  deleteUserAccount,
  deleteUserAccountDetailed,
  findSoleOwnerOrganizations,
  getAccountDeletionPreflight,
  AccountDeletionError,
} from "@/lib/account-deletion";

const gift = (overrides: Record<string, unknown> = {}) => ({
  scheduleId: "sch-1",
  organizationId: "org-a",
  organizationName: "Org A",
  fundName: "General Fund",
  amount: 25,
  currency: "USD",
  frequency: "MONTHLY",
  status: "ACTIVE",
  ...overrides,
});

function activeUser(overrides: Partial<{ id: string; deletedAt: Date | null }> = {}) {
  return { id: "user-1", deletedAt: null, ...overrides };
}

describe("findSoleOwnerOrganizations", () => {
  beforeEach(() => {
    findManyOrganizationMembership.mockReset();
    countOrganizationMembership.mockReset();
  });

  it("returns empty when the user owns no organizations", async () => {
    findManyOrganizationMembership.mockResolvedValueOnce([]);
    const result = await findSoleOwnerOrganizations("user-1");
    expect(result).toEqual([]);
    expect(countOrganizationMembership).not.toHaveBeenCalled();
  });

  it("returns empty when another active ORG_OWNER exists for every owned org (multi-org user handled safely)", async () => {
    findManyOrganizationMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { name: "Org A" } },
      { organizationId: "org-b", organization: { name: "Org B" } },
    ]);
    countOrganizationMembership.mockResolvedValueOnce(1); // org-a has another owner
    countOrganizationMembership.mockResolvedValueOnce(2); // org-b has other owners
    const result = await findSoleOwnerOrganizations("user-1");
    expect(result).toEqual([]);
  });

  it("blocks exactly the organizations where the user is the only active ORG_OWNER, scoped per org", async () => {
    findManyOrganizationMembership.mockResolvedValueOnce([
      { organizationId: "org-a", organization: { name: "Org A" } },
      { organizationId: "org-b", organization: { name: "Org B" } },
    ]);
    countOrganizationMembership.mockResolvedValueOnce(0); // org-a: sole owner
    countOrganizationMembership.mockResolvedValueOnce(1); // org-b: has a co-owner
    const result = await findSoleOwnerOrganizations("user-1");
    expect(result).toEqual([{ id: "org-a", name: "Org A" }]);

    // Tenant isolation: each org's owner count is scoped to that organizationId.
    expect(countOrganizationMembership).toHaveBeenNthCalledWith(1, {
      where: expect.objectContaining({ organizationId: "org-a", status: "active", userId: { not: "user-1" } }),
    });
    expect(countOrganizationMembership).toHaveBeenNthCalledWith(2, {
      where: expect.objectContaining({ organizationId: "org-b", status: "active", userId: { not: "user-1" } }),
    });
  });
});

describe("deleteUserAccount", () => {
  beforeEach(() => {
    findUniqueUser.mockReset();
    findManyOrganizationMembership.mockReset();
    countOrganizationMembership.mockReset();
    transaction.mockClear();
    transaction.mockImplementation((fn: (tx: typeof txClient) => unknown) => fn(txClient));
    updateUser.mockClear();
    deleteManyOrganizationMembership.mockClear();
    updateManyOrgMember.mockClear();
    updateManyPtaHouseholdAdult.mockClear();
    findManyOrganizationMembership.mockResolvedValue([]);
    cancelRecurringGiftsForAccountDeletion.mockReset();
    cancelRecurringGiftsForAccountDeletion.mockResolvedValue({ cancelled: [], failed: [] });
    listRecurringGiftsAffectedByDeletion.mockReset();
    listRecurringGiftsAffectedByDeletion.mockResolvedValue([]);
  });

  // ── Recurring gifts (regression: they used to keep charging after deletion) ──

  it("cancels the person's recurring gifts before anonymizing, and reports them", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    const order: string[] = [];
    cancelRecurringGiftsForAccountDeletion.mockImplementationOnce(async () => {
      order.push("cancel-gifts");
      return { cancelled: [{ ...gift(), providerState: "cancelled" }], failed: [] };
    });
    transaction.mockImplementationOnce((fn: (tx: typeof txClient) => unknown) => {
      order.push("anonymize");
      return fn(txClient);
    });

    const result = await deleteUserAccountDetailed({ userId: "user-1" });

    expect(order).toEqual(["cancel-gifts", "anonymize"]);
    expect(cancelRecurringGiftsForAccountDeletion).toHaveBeenCalledWith("user-1");
    expect(result.outcome).toBe("DELETED");
    expect(result.cancelledRecurringGifts).toEqual([
      { organizationName: "Org A", fundName: "General Fund", amount: 25, currency: "USD", frequency: "MONTHLY" },
    ]);
  });

  it("does NOT delete the account, and does not claim to, when a recurring gift could not be cancelled: it is held for review", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    cancelRecurringGiftsForAccountDeletion.mockResolvedValueOnce({
      cancelled: [{ ...gift({ scheduleId: "sch-ok", fundName: "Building Fund" }), providerState: "cancelled" }],
      failed: [{ ...gift({ scheduleId: "sch-bad" }), reason: "cancel_failed:api_connection_error" }],
    });

    const error = await deleteUserAccountDetailed({ userId: "user-1" }).catch((e) => e);

    expect(error).toBeInstanceOf(AccountDeletionError);
    expect(error.code).toBe("DELETION_PENDING_RESOLUTION");
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/nothing has been deleted/);
    expect(error.message).toMatch(/not marked as cancelled/);
    expect(error.message).toMatch(/General Fund \(Org A\): the payment provider could not be reached/);
    // Held for review, with the reason classified; one record per person.
    expect(upsertDeletionReview).toHaveBeenCalledTimes(1);
    const held = upsertDeletionReview.mock.calls[0][0] as unknown as { where: { userId: string }; create: { issues: { scheduleId: string; category: string }[] } };
    expect(held.where).toEqual({ userId: "user-1" });
    expect(held.create.issues).toEqual([expect.objectContaining({ scheduleId: "sch-bad", category: "TEMPORARY_FAILURE" })]);
    expect(error.failedRecurringGifts).toEqual([{ organizationName: "Org A", fundName: "General Fund" }]);
    // The account is untouched: no anonymization, no membership removal.
    expect(transaction).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
    expect(deleteManyOrganizationMembership).not.toHaveBeenCalled();
  });

  it("completes on a retry once the remaining gift can be cancelled", async () => {
    findUniqueUser.mockResolvedValue(activeUser());
    cancelRecurringGiftsForAccountDeletion
      .mockResolvedValueOnce({ cancelled: [], failed: [{ ...gift(), reason: "cancel_failed:rate_limit" }] })
      .mockResolvedValueOnce({ cancelled: [{ ...gift(), providerState: "cancelled" }], failed: [] });

    await expect(deleteUserAccount({ userId: "user-1" })).rejects.toMatchObject({ code: "DELETION_PENDING_RESOLUTION" });
    await expect(deleteUserAccount({ userId: "user-1" })).resolves.toBe("DELETED");
    expect(transaction).toHaveBeenCalledTimes(1);
    // The successful retry closes the person's review.
    expect(updateManyDeletionReview).toHaveBeenCalledWith({
      where: { userId: "user-1", status: { not: "COMPLETED" } },
      data: { status: "COMPLETED", resolvedAt: expect.any(Date) },
    });
  });

  it("checks sole ownership BEFORE touching any recurring gift: a blocked owner's gifts are left alone", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    findManyOrganizationMembership.mockResolvedValueOnce([{ organizationId: "org-a", organization: { name: "Org A" } }]);
    countOrganizationMembership.mockResolvedValueOnce(0);

    const error = await deleteUserAccount({ userId: "user-1" }).catch((e) => e);

    expect(error.code).toBe("SOLE_ORG_OWNER");
    expect(error.message).toMatch(/Settings \u2192 Users/);
    expect(error.message).toMatch(/support@getunestra\.com/);
    expect(cancelRecurringGiftsForAccountDeletion).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("does not touch recurring gifts for an account that is already deleted (duplicate request)", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser({ deletedAt: new Date() }));
    const result = await deleteUserAccountDetailed({ userId: "user-1" });
    expect(result).toEqual({ outcome: "ALREADY_DELETED", cancelledRecurringGifts: [] });
    expect(cancelRecurringGiftsForAccountDeletion).not.toHaveBeenCalled();
  });

  it("preflight reports the ownership block and the gifts that would be cancelled, changing nothing", async () => {
    findManyOrganizationMembership.mockResolvedValueOnce([{ organizationId: "org-a", organization: { name: "Org A" } }]);
    countOrganizationMembership.mockResolvedValueOnce(0);
    listRecurringGiftsAffectedByDeletion.mockResolvedValueOnce([gift()]);

    const preflight = await getAccountDeletionPreflight("user-1");

    expect(preflight.blockedByOrganizations).toEqual([{ id: "org-a", name: "Org A" }]);
    expect(preflight.recurringGifts).toEqual([
      { organizationName: "Org A", fundName: "General Fund", amount: 25, currency: "USD", frequency: "MONTHLY" },
    ]);
    expect(cancelRecurringGiftsForAccountDeletion).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("anonymizes a normal member's account and bumps mobileTokenVersion (session invalidation)", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());

    const result = await deleteUserAccount({ userId: "user-1" });

    expect(result).toBe("DELETED");
    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "user-1" },
        data: expect.objectContaining({
          mobileTokenVersion: { increment: 1 },
          deletedAt: expect.any(Date),
          passwordHash: expect.stringContaining("deleted:"),
        }),
      })
    );
  });

  it("never deletes the User row itself -- prisma.user.delete is never invoked", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    await deleteUserAccount({ userId: "user-1" });
    expect(txClient.user).not.toHaveProperty("delete");
  });

  it("unlinks org-roster rows via SetNull instead of deleting the organization or its records", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    await deleteUserAccount({ userId: "user-1" });

    expect(updateManyOrgMember).toHaveBeenCalledWith({ where: { userId: "user-1" }, data: { userId: null } });
    expect(updateManyPtaHouseholdAdult).toHaveBeenCalledWith({ where: { userId: "user-1" }, data: { userId: null } });
    // Only the user's own membership rows are removed -- never an org, and
    // never any financial/case/audit record (this mock has no delete method
    // for those models at all, so any attempt would throw).
    expect(deleteManyOrganizationMembership).toHaveBeenCalledWith({ where: { userId: "user-1" } });
  });

  it("blocks deletion when the user is the sole ORG_OWNER, without mutating anything", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    findManyOrganizationMembership.mockResolvedValueOnce([{ organizationId: "org-a", organization: { name: "Org A" } }]);
    countOrganizationMembership.mockResolvedValueOnce(0);

    const result = deleteUserAccount({ userId: "user-1" });
    await expect(result).rejects.toBeInstanceOf(AccountDeletionError);
    await expect(result).rejects.toMatchObject({
      code: "SOLE_ORG_OWNER",
      blockedByOrganizations: [{ id: "org-a", name: "Org A" }],
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("checks once more inside the transaction: the other owner may have left in between", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser());
    findManyOrganizationMembership.mockResolvedValue([{ organizationId: "org-a", organization: { name: "Org A" } }]);
    countOrganizationMembership.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(deleteUserAccount({ userId: "user-1" })).rejects.toMatchObject({ code: "SOLE_ORG_OWNER" });
    expect(deleteManyOrganizationMembership).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("is idempotent: a second deletion request on an already-deleted user is a safe no-op", async () => {
    findUniqueUser.mockResolvedValueOnce(activeUser({ deletedAt: new Date("2026-08-01") }));
    const result = await deleteUserAccount({ userId: "user-1" });
    expect(result).toBe("ALREADY_DELETED");
    expect(transaction).not.toHaveBeenCalled();
  });

  it("is idempotent when the user row can't be found at all", async () => {
    findUniqueUser.mockResolvedValueOnce(null);
    const result = await deleteUserAccount({ userId: "does-not-exist" });
    expect(result).toBe("ALREADY_DELETED");
    expect(transaction).not.toHaveBeenCalled();
  });
});
