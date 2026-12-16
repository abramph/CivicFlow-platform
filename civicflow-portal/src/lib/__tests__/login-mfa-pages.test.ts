import { beforeEach, describe, expect, it, vi } from "vitest";

const { getServerSession } = vi.hoisted(() => ({ getServerSession: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/authOptions", () => ({ authOptions: {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("@/components/LoginForm", () => ({ LoginForm: () => null }));
vi.mock("@/components/MfaChallengeContent", () => ({ MfaChallengeContent: () => null }));

import LoginPage from "@/app/login/page";
import MfaPage from "@/app/login/mfa/page";

type Page = typeof LoginPage | typeof MfaPage;
const open = (page: Page, session: unknown, redirectTo?: string) => {
  getServerSession.mockResolvedValue(session);
  return page({ searchParams: Promise.resolve({ redirectTo }) }).then(() => "shown", (error: Error) => error.message);
};
const pending = (minutes: number) => ({ mfaPending: true, mfaChallengeExpiresAt: new Date(Date.now() + minutes * 60_000).toISOString() });
const CHECK_IN = "/attendance/check-in?t=1";

describe("between the password and the code", () => {
  beforeEach(() => vi.clearAllMocks());

  it("the sign-in page leads to the code page while the code can still be entered", async () => {
    expect(await open(LoginPage, pending(5))).toBe("redirect /login/mfa");
    expect(await open(LoginPage, pending(5), CHECK_IN)).toBe(`redirect /login/mfa?redirectTo=${encodeURIComponent(CHECK_IN)}`);
    expect(await open(LoginPage, pending(5), "https://evil.example/")).toBe("redirect /login/mfa");
  });

  it("and lets people start again once it has expired or was used", async () => {
    expect(await open(LoginPage, pending(-1))).toBe("shown");
    expect(await open(LoginPage, { mfaPending: true, mfaChallengeExpiresAt: null })).toBe("shown");
    expect(await open(LoginPage, null)).toBe("shown");
  });

  it("the code page is shown only to people who are waiting for it", async () => {
    expect(await open(MfaPage, pending(5))).toBe("shown");
    expect(await open(MfaPage, pending(-1))).toBe("shown"); // says that the code expired
    expect(await open(MfaPage, null)).toBe("redirect /login");
    expect(await open(MfaPage, { userId: "u1" })).toBe("redirect /select-organization");
    expect(await open(MfaPage, { userId: "u1" }, "//evil.example")).toBe("redirect /select-organization");
  });
});

describe("a session that is waiting for its code", () => {
  it("is not signed in anywhere", async () => {
    const guards = await import("@/lib/auth-guards");
    getServerSession.mockResolvedValue({ ...pending(5), mfaUserId: "u1", mfaTokenId: "t1" });
    await expect(guards.requireOrganization("throw")).rejects.toMatchObject({ status: 401 });
    await expect(guards.requirePermission("members:read", "throw")).rejects.toMatchObject({ status: 401 });
    await expect(guards.requireRole("READ_ONLY", "throw")).rejects.toMatchObject({ status: 401 });
    await expect(guards.requireAuth()).rejects.toThrow("redirect /login");
  });
});
