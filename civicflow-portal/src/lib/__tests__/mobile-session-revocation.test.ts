import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteManyDeviceToken = vi.fn().mockResolvedValue({ count: 0 });
const updateUser = vi.fn().mockResolvedValue({ id: "user-1" });
const consumeToken = vi.fn();
const checkToken = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    mobileDeviceToken: { deleteMany: (...args: unknown[]) => deleteManyDeviceToken(...args) },
    user: { update: (...args: unknown[]) => updateUser(...args) },
  },
}));

vi.mock("@/lib/mobile-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mobile-auth")>();
  return {
    ...actual,
    requireMobileAuth: vi.fn().mockResolvedValue({ userId: "user-1", email: "member@example.com" }),
  };
});

vi.mock("@/lib/auth-tokens", () => ({
  consumeToken: (...args: unknown[]) => consumeToken(...args),
  checkToken: (...args: unknown[]) => checkToken(...args),
}));

import { POST as logoutPOST } from "@/app/api/mobile/auth/logout/route";
import { POST as resetPasswordPOST } from "@/app/api/auth/reset-password/route";

describe("POST /api/mobile/auth/logout", () => {
  beforeEach(() => {
    deleteManyDeviceToken.mockClear();
    updateUser.mockClear();
  });

  it("bumps mobileTokenVersion, revoking every outstanding token for the account", async () => {
    const response = await logoutPOST(
      new Request("https://portal.test/api/mobile/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    );

    expect(response.status).toBe(200);
    expect(updateUser).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { mobileTokenVersion: { increment: 1 } },
    });
  });

  it("removes every push token of the account, since every device is signed out", async () => {
    await logoutPOST(
      new Request("https://portal.test/api/mobile/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    );

    expect(deleteManyDeviceToken).toHaveBeenCalledWith({ where: { userId: "user-1" } });
  });
});

describe("POST /api/auth/reset-password", () => {
  beforeEach(() => {
    updateUser.mockClear();
    deleteManyDeviceToken.mockClear();
    consumeToken.mockReset();
    consumeToken.mockResolvedValue({ ok: true, userId: "user-1" });
    checkToken.mockReset();
    checkToken.mockResolvedValue({ ok: true, id: "link-1", userId: "user-1" });
  });

  it("refuses a wrong link before it takes a place in the line, and limits each address", async () => {
    checkToken.mockResolvedValue({ ok: false, error: "Invalid or expired link." });
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) {
      const response = await resetPasswordPOST(
        new Request("https://portal.test/api/auth/reset-password", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.77" },
          body: JSON.stringify({ token: "wrong", password: "a-new-strong-password" }),
        })
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([...Array(8).fill(400), 429]);
    expect(consumeToken).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("bumps mobileTokenVersion alongside the password change", async () => {
    const response = await resetPasswordPOST(
      new Request("https://portal.test/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "reset-token", password: "a-new-strong-password" }),
      })
    );

    expect(response.status).toBe(200);
    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "user-1" },
        data: expect.objectContaining({ mobileTokenVersion: { increment: 1 } }),
      })
    );
    expect(deleteManyDeviceToken).toHaveBeenCalledWith({ where: { userId: "user-1" } });
  });
});
