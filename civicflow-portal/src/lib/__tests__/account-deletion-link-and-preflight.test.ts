import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression suite for the account-deletion link:
 *  - validating it must not consume it (so a refused sole owner can come back);
 *  - expiry, wrong type and "already used" are still enforced;
 *  - the read-only preflight identifies the person only by link or session.
 */

const findUniqueToken = vi.fn();
const updateToken = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    accountVerificationToken: {
      findUnique: (...a: unknown[]) => findUniqueToken(...a),
      update: (...a: unknown[]) => updateToken(...a),
    },
  },
}));

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/authOptions", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: vi.fn().mockResolvedValue(null) }));

const getAccountDeletionPreflight = vi.fn();
vi.mock("@/lib/account-deletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-deletion")>();
  return { ...actual, getAccountDeletionPreflight: (...a: unknown[]) => getAccountDeletionPreflight(...a) };
});

import { peekToken } from "@/lib/auth-tokens";
import { POST as preflight } from "@/app/api/account/delete-preflight/route";

const future = () => new Date(Date.now() + 10 * 60 * 1000);
const past = () => new Date(Date.now() - 1000);

function request(body: unknown) {
  return new Request("https://portal.test/api/account/delete-preflight", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getAccountDeletionPreflight.mockResolvedValue({ blockedByOrganizations: [], recurringGifts: [] });
});

describe("peekToken", () => {
  it("accepts a valid link and does NOT mark it used", async () => {
    findUniqueToken.mockResolvedValue({ id: "t1", userId: "user-1", type: "account_deletion", usedAt: null, expiresAt: future() });
    expect(await peekToken("tok", "account_deletion")).toEqual({ ok: true, userId: "user-1" });
    // The same link validates again — this is what lets a sole owner return.
    expect(await peekToken("tok", "account_deletion")).toEqual({ ok: true, userId: "user-1" });
    expect(updateToken).not.toHaveBeenCalled();
  });

  it("rejects an expired link", async () => {
    findUniqueToken.mockResolvedValueOnce({ id: "t1", userId: "user-1", type: "account_deletion", usedAt: null, expiresAt: past() });
    const result = await peekToken("tok", "account_deletion");
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringMatching(/expired/i) });
  });

  it("rejects a link that was already used", async () => {
    findUniqueToken.mockResolvedValueOnce({ id: "t1", userId: "user-1", type: "account_deletion", usedAt: new Date(), expiresAt: future() });
    expect((await peekToken("tok", "account_deletion")).ok).toBe(false);
  });

  it("rejects a link of another type (a password-reset link cannot delete an account)", async () => {
    findUniqueToken.mockResolvedValueOnce({ id: "t1", userId: "user-1", type: "password_reset", usedAt: null, expiresAt: future() });
    expect((await peekToken("tok", "account_deletion")).ok).toBe(false);
  });

  it("rejects an unknown link — including one removed by a completed deletion (reuse)", async () => {
    findUniqueToken.mockResolvedValueOnce(null);
    expect((await peekToken("tok", "account_deletion")).ok).toBe(false);
  });
});

describe("POST /api/account/delete-preflight", () => {
  it("with a valid link: reports the block and the gifts for THAT link's account", async () => {
    findUniqueToken.mockResolvedValueOnce({ id: "t1", userId: "user-1", type: "account_deletion", usedAt: null, expiresAt: future() });
    getAccountDeletionPreflight.mockResolvedValueOnce({
      blockedByOrganizations: [{ id: "org-a", name: "Org A" }],
      recurringGifts: [{ organizationName: "Org A", fundName: "General Fund", amount: 25, currency: "USD", frequency: "MONTHLY" }],
    });

    const response = await preflight(request({ token: "tok" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(getAccountDeletionPreflight).toHaveBeenCalledWith("user-1");
    expect(body.canDelete).toBe(false);
    expect(body.blockedByOrganizations).toEqual([{ id: "org-a", name: "Org A" }]);
    expect(body.recurringGifts).toHaveLength(1);
    expect(updateToken).not.toHaveBeenCalled();
  });

  it("with an invalid link: 400 and nothing disclosed", async () => {
    findUniqueToken.mockResolvedValueOnce(null);
    const response = await preflight(request({ token: "bad" }));
    expect(response.status).toBe(400);
    expect(getAccountDeletionPreflight).not.toHaveBeenCalled();
  });

  it("without a link and without a session: 401 and nothing disclosed", async () => {
    getServerSession.mockResolvedValueOnce(null);
    const response = await preflight(request({}));
    expect(response.status).toBe(401);
    expect(getAccountDeletionPreflight).not.toHaveBeenCalled();
  });

  it("without a link but signed in: uses the session's own user", async () => {
    getServerSession.mockResolvedValueOnce({ userId: "user-9" });
    const response = await preflight(request({}));
    expect(response.status).toBe(200);
    expect(getAccountDeletionPreflight).toHaveBeenCalledWith("user-9");
  });

  it("ignores any user id or email supplied in the request body", async () => {
    getServerSession.mockResolvedValueOnce({ userId: "user-9" });
    await preflight(request({ userId: "victim", email: "victim@example.org" }));
    expect(getAccountDeletionPreflight).toHaveBeenCalledWith("user-9");
  });

  it("a pending-MFA session (no user id) is not signed in", async () => {
    getServerSession.mockResolvedValueOnce({ mfaPending: true });
    const response = await preflight(request({}));
    expect(response.status).toBe(401);
  });
});
