import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { hash, update, enabled, getServerSession, overlay } = vi.hoisted(() => ({ hash: vi.fn(), update: vi.fn(), enabled: vi.fn(), getServerSession: vi.fn(), overlay: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where, select }: { where: { id: string }; select: Record<string, boolean> }) =>
        select.passwordHash ? hash(where.id) : select.mfaEnabled ? { mfaEnabled: enabled() } : { email: "a@example.org", deletedAt: null },
      updateMany: update,
    },
  },
}));
vi.mock("@/lib/org-context", () => ({ resolveActiveOrganization: async () => null, getUserOrgMemberships: async () => [] }));
vi.mock("@/lib/platform-access", () => ({ getPlatformAccessForUser: async () => ({ hasPlatformAccess: true, platformRoles: ["SUPER_ADMIN"] }) }));
vi.mock("@/lib/impersonation", () => ({ resolveImpersonationOverlay: overlay }));

import { authOptions, passwordMark } from "@/lib/authOptions";
import { GET as setup } from "@/app/api/auth/mfa/setup/route";

const callbacks = authOptions.callbacks as unknown as {
  jwt: (args: { token: Record<string, unknown>; user?: unknown }) => Promise<Record<string, unknown>>;
  session: (args: { session: Session; token: Record<string, unknown> }) => Promise<Session>;
};
const signIn = () => callbacks.jwt({ token: {}, user: { id: "u1", email: "a@example.org", organizationId: null, role: null, passwordMark: passwordMark("old") } });
const read = async (token: Record<string, unknown>) => callbacks.session({ session: {} as Session, token });

beforeEach(() => {
  vi.clearAllMocks();
  hash.mockResolvedValue({ passwordHash: "old" });
  overlay.mockResolvedValue(null);
});

describe("a browser session and the password it was made with", () => {
  it("works while the password stays the same", async () => {
    expect(await read(await signIn())).toMatchObject({ userId: "u1", hasPlatformAccess: true });
  });

  it("ends when the password changes, with everything it allowed", async () => {
    const token = await signIn();
    hash.mockResolvedValue({ passwordHash: "new" });
    expect(await read(token)).toMatchObject({ userId: undefined, userEmail: undefined, organizationId: null, hasPlatformAccess: false, permissions: [] });
    // Renewing the cookie doesn't bring it back.
    expect(await read(await callbacks.jwt({ token }))).toMatchObject({ userId: undefined });
  });

  it("from before this check has to sign in once more", async () => {
    expect(await read({ userId: "u1", userEmail: "a@example.org" })).toMatchObject({ userId: undefined });
  });

  it("while acting as a member depends on the administrator's own password", async () => {
    overlay.mockResolvedValue({ targetUserId: "member", targetEmail: "m@example.org" });
    const token = await signIn();
    expect((await read(token)).userId).toBe("member");
    expect(hash).toHaveBeenCalledWith("u1");
    hash.mockResolvedValue({ passwordHash: "new" });
    expect((await read(token)).userId).toBeUndefined();
  });

  it("never hands the password or its mark to the page", async () => {
    expect(JSON.stringify(await read(await signIn()))).not.toMatch(/passwordHash|passwordMark/);
  });
});

describe("the two-step setup address", () => {
  it("doesn't replace a second factor in use", async () => {
    getServerSession.mockResolvedValue({ userId: "u1", userEmail: "a@example.org" });
    enabled.mockReturnValue(true);
    expect((await setup()).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("still starts the setup when two-step sign-in is off", async () => {
    getServerSession.mockResolvedValue({ userId: "u1", userEmail: "a@example.org" });
    enabled.mockReturnValue(false);
    update.mockResolvedValue({ count: 1 });
    expect((await setup()).status).toBe(200);
    expect(update.mock.calls[0][0].where).toEqual({ id: "u1", mfaEnabled: false });
  });

  it("hands out nothing when it was switched on in another tab meanwhile", async () => {
    getServerSession.mockResolvedValue({ userId: "u1", userEmail: "a@example.org" });
    enabled.mockReturnValue(false);
    update.mockResolvedValue({ count: 0 });
    const response = await setup();
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("secret");
  });
});
