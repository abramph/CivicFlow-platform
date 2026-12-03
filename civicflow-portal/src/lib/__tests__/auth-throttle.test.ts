import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for two confirmed defects (2026-12 security review):
 *  1. the web second-factor challenge accepted unlimited code guesses;
 *  2. nothing limited password guesses against ONE account on the web
 *     sign-in (and the mobile sign-in limited only per network address).
 * The real rate limiter runs (in-memory); only the database, the session
 * and the password/code comparison are stubbed.
 */

process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";

const h = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  findUniqueUser: vi.fn(),
  findUniqueChallenge: vi.fn(),
  findFirstChallenge: vi.fn(),
  bcryptCompare: vi.fn(),
  totpVerify: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => h.getServerSession(...a) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => h.findUniqueUser(...a), update: vi.fn() },
    mfaChallengeToken: {
      findUnique: (...a: unknown[]) => h.findUniqueChallenge(...a),
      findFirst: (...a: unknown[]) => h.findFirstChallenge(...a),
      create: vi.fn().mockResolvedValue({ id: "c1", token: "completion-token" }),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    organizationMembership: { findFirst: vi.fn().mockResolvedValue(null), count: vi.fn().mockResolvedValue(1) },
    ptaHouseholdAdult: { count: vi.fn().mockResolvedValue(0) },
  },
}));
vi.mock("bcryptjs", () => ({
  default: { compare: (...a: unknown[]) => h.bcryptCompare(...a) },
  compare: (...a: unknown[]) => h.bcryptCompare(...a),
}));
vi.mock("@/lib/totp", () => ({ totpVerify: (...a: unknown[]) => h.totpVerify(...a) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import {
  MFA_ATTEMPTS_PER_ACCOUNT,
  SIGN_IN_ATTEMPTS_PER_ACCOUNT,
  TooManyAttemptsError,
  countMfaAttempt,
  countSignInAttempt,
} from "@/lib/auth-throttle";
import { authOptions } from "@/lib/authOptions";
import { getClientIp } from "@/lib/rate-limit";
import { POST as webMfaChallenge } from "@/app/api/auth/mfa/challenge/route";
import { POST as mobileMfaChallenge } from "@/app/api/mobile/auth/mfa/challenge/route";
import { POST as mobileLogin } from "@/app/api/mobile/auth/login/route";

let seq = 0;
const unique = (prefix: string) => `${prefix}-${Date.now()}-${++seq}`;
/** Every request from a new address, to prove the limit does not depend on it. */
const newAddress = () => `203.0.113.${(++seq % 250) + 1}`;

type Authorize = (credentials: Record<string, string>, req: unknown) => Promise<unknown>;
type CredentialsProviderShape = { options?: { id?: string; authorize?: Authorize } };
const webAuthorize = (authOptions.providers as unknown as CredentialsProviderShape[]).find((p) => p.options?.id === "saas-credentials")!.options!
  .authorize!;

beforeEach(() => {
  vi.clearAllMocks();
  h.bcryptCompare.mockResolvedValue(false);
  h.totpVerify.mockReturnValue(false);
  h.findFirstChallenge.mockResolvedValue(null);
});

describe("per-account counters", () => {
  it("sign-in: allows the configured number, then refuses, per account", async () => {
    const email = `${unique("a")}@example.org`;
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) expect((await countSignInAttempt(email)).allowed).toBe(true);
    const refused = await countSignInAttempt(email);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect((await countSignInAttempt(`${unique("b")}@example.org`)).allowed).toBe(true);
  });

  it("sign-in: case and surrounding spaces do not give a fresh budget", async () => {
    const email = `${unique("case")}@example.org`;
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) await countSignInAttempt(email);
    expect((await countSignInAttempt(`  ${email.toUpperCase()} `)).allowed).toBe(false);
  });

  it("second factor: allows the configured number, then refuses, per user", async () => {
    const user = unique("user");
    for (let i = 0; i < MFA_ATTEMPTS_PER_ACCOUNT; i++) expect((await countMfaAttempt(user)).allowed).toBe(true);
    expect((await countMfaAttempt(user)).allowed).toBe(false);
    expect((await countMfaAttempt(unique("user"))).allowed).toBe(true);
  });
});

describe("web sign-in (NextAuth credentials)", () => {
  it("stops checking passwords for an account after the limit, even with the right password", async () => {
    const email = `${unique("web")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u1", email, passwordHash: "x", deletedAt: null, emailVerified: new Date(), mfaEnabled: false });

    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) {
      expect(await webAuthorize({ email, password: `guess-${i}` }, {})).toBeNull();
    }
    expect(h.bcryptCompare).toHaveBeenCalledTimes(SIGN_IN_ATTEMPTS_PER_ACCOUNT);

    h.bcryptCompare.mockResolvedValue(true); // the attacker's next guess is correct
    await expect(webAuthorize({ email, password: "correct" }, {})).rejects.toBeInstanceOf(TooManyAttemptsError);
    await expect(webAuthorize({ email, password: "correct" }, {})).rejects.toThrow("TooManyAttempts");
    expect(h.bcryptCompare).toHaveBeenCalledTimes(SIGN_IN_ATTEMPTS_PER_ACCOUNT); // not consulted again
  });

  it("answers the same way for an address with no account (no account discovery)", async () => {
    const email = `${unique("ghost")}@example.org`;
    h.findUniqueUser.mockResolvedValue(null);
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) expect(await webAuthorize({ email, password: "x" }, {})).toBeNull();
    await expect(webAuthorize({ email, password: "x" }, {})).rejects.toBeInstanceOf(TooManyAttemptsError);
  });

  it("a normal successful sign-in is unaffected", async () => {
    const email = `${unique("ok")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u2", email, displayName: "Ok", passwordHash: "x", deletedAt: null, emailVerified: new Date(), mfaEnabled: false });
    h.bcryptCompare.mockResolvedValue(true);
    expect(await webAuthorize({ email, password: "correct" }, {})).toMatchObject({ id: "u2", email });
  });
});

describe("mobile sign-in", () => {
  const login = (email: string, password: string) =>
    mobileLogin(
      new Request("https://app.test/api/mobile/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": newAddress() },
        body: JSON.stringify({ email, password }),
      })
    );

  it("limits guesses per account even when every request comes from a different address", async () => {
    const email = `${unique("mob")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u3", email, passwordHash: "x", mfaEnabled: false });
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) expect((await login(email, `guess-${i}`)).status).toBe(401);
    const refused = await login(email, "guess");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("shares the budget with the web sign-in", async () => {
    const email = `${unique("shared")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u4", email, passwordHash: "x", deletedAt: null, emailVerified: new Date(), mfaEnabled: false });
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ACCOUNT; i++) await webAuthorize({ email, password: "x" }, {});
    expect((await login(email, "x")).status).toBe(429);
  });
});

describe("second-factor challenge", () => {
  it("web: refuses further guesses after the limit — including a correct one", async () => {
    const userId = unique("mfa-web");
    h.getServerSession.mockResolvedValue({ mfaPending: true, mfaUserId: userId, mfaTokenId: "t1" });
    h.findUniqueChallenge.mockResolvedValue({ id: "t1", type: "pending", userId, expiresAt: new Date(Date.now() + 60_000) });
    h.findUniqueUser.mockResolvedValue({ mfaSecret: "SECRET", mfaBackupCodes: [] });

    const attempt = (code: string) =>
      webMfaChallenge(
        new Request("https://app.test/api/auth/mfa/challenge", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": newAddress() },
          body: JSON.stringify({ code }),
        })
      );

    for (let i = 0; i < MFA_ATTEMPTS_PER_ACCOUNT; i++) expect((await attempt(`00000${i}`)).status).toBe(400);
    h.totpVerify.mockReturnValue(true);
    const refused = await attempt("123456");
    expect(refused.status).toBe(429);
    expect((await refused.json()).completionToken).toBeUndefined();
    expect(h.totpVerify).toHaveBeenCalledTimes(MFA_ATTEMPTS_PER_ACCOUNT);
  });

  it("web: a first correct code still succeeds", async () => {
    const userId = unique("mfa-ok");
    h.getServerSession.mockResolvedValue({ mfaPending: true, mfaUserId: userId, mfaTokenId: "t2" });
    h.findUniqueChallenge.mockResolvedValue({ id: "t2", type: "pending", userId, expiresAt: new Date(Date.now() + 60_000) });
    h.findUniqueUser.mockResolvedValue({ mfaSecret: "SECRET", mfaBackupCodes: [] });
    h.totpVerify.mockReturnValue(true);
    const res = await webMfaChallenge(
      new Request("https://app.test/api/auth/mfa/challenge", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": newAddress() },
        body: JSON.stringify({ code: "123456" }),
      })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).completionToken).toBe("completion-token");
  });

  it("web: without a pending challenge nothing is counted against anyone", async () => {
    h.getServerSession.mockResolvedValue(null);
    const res = await webMfaChallenge(
      new Request("https://app.test/api/auth/mfa/challenge", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": newAddress() },
        body: JSON.stringify({ code: "123456" }),
      })
    );
    expect(res.status).toBe(401);
  });

  it("mobile: limits guesses per account across addresses, and shares the budget with the web challenge", async () => {
    const userId = unique("mfa-mob");
    h.findUniqueChallenge.mockResolvedValue({ id: "t3", type: "pending", userId, expiresAt: new Date(Date.now() + 60_000) });
    h.findUniqueUser.mockResolvedValue({ id: userId, email: "m@example.org", displayName: "M", mobileTokenVersion: 0, mfaSecret: "SECRET", mfaBackupCodes: [] });
    const attempt = () =>
      mobileMfaChallenge(
        new Request("https://app.test/api/mobile/auth/mfa/challenge", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": newAddress() },
          body: JSON.stringify({ mfaToken: "tok", code: "000000" }),
        })
      );
    for (let i = 0; i < MFA_ATTEMPTS_PER_ACCOUNT; i++) expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
    expect((await countMfaAttempt(userId)).allowed).toBe(false);
  });
});

describe("client address used for per-address limits", () => {
  const withHeaders = (headers: Record<string, string>) => new Request("https://app.test/", { headers });

  it("prefers the address Cloudflare reports over a client-supplied X-Forwarded-For", () => {
    expect(getClientIp(withHeaders({ "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "1.2.3.4, 198.51.100.7" }))).toBe("198.51.100.7");
  });

  it("falls back to X-Forwarded-For, then X-Real-IP, when not behind Cloudflare", () => {
    expect(getClientIp(withHeaders({ "x-forwarded-for": "198.51.100.8, 10.0.0.1" }))).toBe("198.51.100.8");
    expect(getClientIp(withHeaders({ "x-real-ip": "198.51.100.9" }))).toBe("198.51.100.9");
    expect(getClientIp(withHeaders({}))).toBe("unknown");
  });
});
