import { beforeEach, describe, expect, it, vi } from "vitest";

// The route validates the link without consuming it (peekToken). consumeToken
// is mocked separately so the tests can prove it is never called.
const peekToken = vi.fn();
const consumeToken = vi.fn();
vi.mock("@/lib/auth-tokens", () => ({
  peekToken: (...args: unknown[]) => peekToken(...args),
  consumeToken: (...args: unknown[]) => consumeToken(...args),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: vi.fn().mockResolvedValue(null) }));

const deleteUserAccount = vi.fn();
const cancelledRecurringGifts: { current: unknown[] } = { current: [] };
vi.mock("@/lib/account-deletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-deletion")>();
  return {
    ...actual,
    deleteUserAccount: (...args: unknown[]) => deleteUserAccount(...args),
    // The routes call the detailed variant; it is driven by the same mock so
    // every existing expectation about the service call still applies.
    deleteUserAccountDetailed: async (...args: unknown[]) => ({
      outcome: await deleteUserAccount(...args),
      cancelledRecurringGifts: cancelledRecurringGifts.current,
    }),
  };
});

import { POST } from "@/app/api/account/delete-confirm/route";

function makeRequest(token: string) {
  return new Request("https://portal.test/api/account/delete-confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

describe("POST /api/account/delete-confirm", () => {
  beforeEach(() => {
    peekToken.mockReset();
    consumeToken.mockReset();
    deleteUserAccount.mockReset();
    cancelledRecurringGifts.current = [];
  });

  it("rejects an invalid/expired token without touching the account", async () => {
    peekToken.mockResolvedValueOnce({ ok: false, error: "This link has expired or was already used." });
    const response = await POST(makeRequest("bad-token"));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("deletes the account tied to a valid token", async () => {
    peekToken.mockResolvedValueOnce({ ok: true, userId: "user-1" });
    deleteUserAccount.mockResolvedValueOnce("DELETED");

    const response = await POST(makeRequest("good-token"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(deleteUserAccount).toHaveBeenCalledWith({ userId: "user-1" });
  });

  it("surfaces the sole-ORG_OWNER block instead of deleting", async () => {
    peekToken.mockResolvedValueOnce({ ok: true, userId: "user-1" });
    const { AccountDeletionError } = await import("@/lib/account-deletion");
    deleteUserAccount.mockRejectedValueOnce(
      new AccountDeletionError("blocked", { code: "SOLE_ORG_OWNER", status: 409, blockedByOrganizations: [{ id: "org-a", name: "Org A" }] })
    );

    const response = await POST(makeRequest("good-token"));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe("SOLE_ORG_OWNER");
  });

  it("validates the account_deletion token type specifically (not password_reset/email_verification)", async () => {
    peekToken.mockResolvedValueOnce({ ok: true, userId: "user-1" });
    deleteUserAccount.mockResolvedValueOnce("DELETED");
    await POST(makeRequest("good-token"));
    expect(peekToken).toHaveBeenCalledWith("good-token", "account_deletion");
  });

  // Regression: the link used to be consumed BEFORE the eligibility check, so
  // a sole owner who was (correctly) refused had to request a new link after
  // transferring ownership.
  it("does not consume the link when a sole owner is refused, so the same link works after ownership is transferred", async () => {
    const { AccountDeletionError } = await import("@/lib/account-deletion");
    peekToken.mockResolvedValue({ ok: true, userId: "user-1" });
    deleteUserAccount.mockRejectedValueOnce(
      new AccountDeletionError("blocked", { code: "SOLE_ORG_OWNER", status: 409, blockedByOrganizations: [{ id: "org-a", name: "Org A" }] })
    );

    const refused = await POST(makeRequest("good-token"));
    expect(refused.status).toBe(409);
    expect((await refused.json()).blockedByOrganizations).toEqual([{ id: "org-a", name: "Org A" }]);
    expect(consumeToken).not.toHaveBeenCalled();

    // Ownership transferred; the very same link now completes the deletion.
    deleteUserAccount.mockResolvedValueOnce("DELETED");
    const completed = await POST(makeRequest("good-token"));
    expect(completed.status).toBe(200);
    expect((await completed.json()).result).toBe("DELETED");
    expect(deleteUserAccount).toHaveBeenCalledTimes(2);
  });

  it("re-runs the eligibility check on every use of the link: repeating the request cannot get past the ownership block", async () => {
    const { AccountDeletionError } = await import("@/lib/account-deletion");
    peekToken.mockResolvedValue({ ok: true, userId: "user-1" });
    deleteUserAccount.mockRejectedValue(
      new AccountDeletionError("blocked", { code: "SOLE_ORG_OWNER", status: 409, blockedByOrganizations: [{ id: "org-a", name: "Org A" }] })
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await POST(makeRequest("good-token"));
      expect(response.status).toBe(409);
    }
    expect(deleteUserAccount).toHaveBeenCalledTimes(3);
  });

  it("rejects an expired link without calling the deletion service", async () => {
    peekToken.mockResolvedValueOnce({ ok: false, error: "This link has expired. Request a new one." });
    const response = await POST(makeRequest("old-token"));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/expired/i);
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("does not report success when a recurring gift could not be cancelled, and leaves the link usable for a retry", async () => {
    const { AccountDeletionError } = await import("@/lib/account-deletion");
    peekToken.mockResolvedValue({ ok: true, userId: "user-1" });
    deleteUserAccount.mockRejectedValueOnce(
      new AccountDeletionError("could not cancel", {
        code: "RECURRING_CANCELLATION_FAILED",
        status: 503,
        failedRecurringGifts: [{ organizationName: "Org A", fundName: "General Fund" }],
      })
    );
    const response = await POST(makeRequest("good-token"));
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.code).toBe("RECURRING_CANCELLATION_FAILED");
    expect(body.failedRecurringGifts).toEqual([{ organizationName: "Org A", fundName: "General Fund" }]);
    expect(consumeToken).not.toHaveBeenCalled();
  });

  it("reports which recurring gifts were cancelled", async () => {
    peekToken.mockResolvedValueOnce({ ok: true, userId: "user-1" });
    deleteUserAccount.mockResolvedValueOnce("DELETED");
    cancelledRecurringGifts.current = [
      { organizationName: "Org A", fundName: "General Fund", amount: 25, currency: "USD", frequency: "MONTHLY" },
    ];
    const body = await (await POST(makeRequest("good-token"))).json();
    expect(body.cancelledRecurringGifts).toHaveLength(1);
  });
});
