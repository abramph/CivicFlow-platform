import { afterEach, beforeEach, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const compare = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: (...args: unknown[]) => findUnique(...args) } } }));
vi.mock("bcryptjs", () => ({ default: { compare: (...args: unknown[]) => compare(...args) } }));
vi.mock("@/lib/auth-throttle", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  countSignInAttempt: async () => ({ allowed: true, retryAfterSeconds: 0 }),
  countSignInAttemptFromAddress: async () => ({ allowed: true, retryAfterSeconds: 0 }),
}));

import { authOptions } from "@/lib/authOptions";

const signIn = () => {
  const provider = authOptions.providers.find((entry) => (entry.options as { id?: string }).id === "saas-credentials");
  const authorize = (provider!.options as unknown as { authorize: (credentials: object, request: object) => Promise<unknown> }).authorize;
  return authorize({ email: "new@example.com", password: "a password" }, { headers: {} });
};

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  findUnique.mockResolvedValue({ id: "u1", email: "new@example.com", passwordHash: "x", emailVerified: false, deletedAt: null });
});
afterEach(() => vi.unstubAllEnvs());

it("tells the person with the right password that the address isn't confirmed", async () => {
  compare.mockResolvedValue(true);
  await expect(signIn()).rejects.toThrow("EmailNotVerified");
});

it("tells nobody else", async () => {
  compare.mockResolvedValue(false);
  await expect(signIn()).resolves.toBeNull();
  findUnique.mockResolvedValue(null);
  await expect(signIn()).resolves.toBeNull();
});
