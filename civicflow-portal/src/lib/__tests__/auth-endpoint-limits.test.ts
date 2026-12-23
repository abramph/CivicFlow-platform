import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sign-up, password-reset and verification-mail requests, and web password
 * attempts per network address, are limited inside the handlers. The real
 * rate limiter runs (in-memory); the database and outgoing mail are stubbed.
 */

process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";

const h = vi.hoisted(() => ({
  findUniqueUser: vi.fn(),
  createUser: vi.fn(),
  sendVerificationEmail: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  bcryptCompare: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...a: unknown[]) => h.findUniqueUser(...a),
      create: (...a: unknown[]) => h.createUser(...a),
      update: vi.fn(),
    },
    mfaChallengeToken: { deleteMany: vi.fn(), create: vi.fn() },
    organizationMembership: { findFirst: vi.fn().mockResolvedValue(null), count: vi.fn().mockResolvedValue(1) },
    ptaHouseholdAdult: { count: vi.fn().mockResolvedValue(0) },
  },
}));
vi.mock("bcryptjs", () => ({
  default: { compare: (...a: unknown[]) => h.bcryptCompare(...a), hash: vi.fn().mockResolvedValue("hashed") },
  compare: (...a: unknown[]) => h.bcryptCompare(...a),
}));
vi.mock("@/lib/auth-tokens", () => ({
  createEmailVerificationToken: vi.fn().mockResolvedValue("tok"),
  createPasswordResetToken: vi.fn().mockResolvedValue("tok"),
}));
vi.mock("@/lib/mail", () => ({
  sendVerificationEmail: (...a: unknown[]) => h.sendVerificationEmail(...a),
  sendPasswordResetEmail: (...a: unknown[]) => h.sendPasswordResetEmail(...a),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import {
  AUTH_MAILS_PER_RECIPIENT,
  SENSITIVE_AUTH_REQUESTS_PER_ADDRESS,
  SIGN_IN_ATTEMPTS_PER_ADDRESS,
  TooManyAttemptsError,
  clientAddressFromHeaders,
} from "@/lib/auth-throttle";
import { authOptions } from "@/lib/authOptions";
import { POST as signup } from "@/app/api/auth/signup/route";
import { POST as forgotPassword } from "@/app/api/auth/forgot-password/route";
import { POST as resendVerification } from "@/app/api/auth/resend-verification/route";

let seq = 0;
const unique = (prefix: string) => `${prefix}-${Date.now()}-${++seq}`;
const newAddress = () => `198.51.100.${(++seq % 250) + 1}`;
const post = (path: string, body: unknown, address: string) =>
  new Request(`https://portal.test/api/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": address },
    body: JSON.stringify(body),
  });

type Authorize = (credentials: Record<string, string>, req: unknown) => Promise<unknown>;
type CredentialsProviderShape = { options?: { id?: string; authorize?: Authorize } };
const webAuthorize = (authOptions.providers as unknown as CredentialsProviderShape[]).find((p) => p.options?.id === "saas-credentials")!.options!
  .authorize!;

beforeEach(() => {
  vi.clearAllMocks();
  h.findUniqueUser.mockResolvedValue(null);
  h.createUser.mockImplementation(async ({ data }: { data: { email: string } }) => ({ id: "new", email: data.email }));
  h.sendVerificationEmail.mockResolvedValue({ sent: true, skipped: false });
  h.sendPasswordResetEmail.mockResolvedValue({ sent: true, skipped: false });
  h.bcryptCompare.mockResolvedValue(false);
});

describe("sign-up", () => {
  it("refuses the ninth request in a minute from one address, before touching the database", async () => {
    const address = `192.0.2.${(++seq % 250) + 1}`;
    for (let i = 0; i < SENSITIVE_AUTH_REQUESTS_PER_ADDRESS; i++) {
      const response = await signup(post("signup", { email: `${unique("s")}@example.org`, password: "long-enough-1" }, address));
      expect(response.status).not.toBe(429);
    }
    const calls = h.findUniqueUser.mock.calls.length;
    const refused = await signup(post("signup", { email: `${unique("s")}@example.org`, password: "long-enough-1" }, address));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBeTruthy();
    expect(h.findUniqueUser.mock.calls.length).toBe(calls);
  });

  it("does not let one address use up another's allowance", async () => {
    const busy = newAddress();
    for (let i = 0; i <= SENSITIVE_AUTH_REQUESTS_PER_ADDRESS; i++) {
      await signup(post("signup", { email: `${unique("s")}@example.org`, password: "long-enough-1" }, busy));
    }
    const other = await signup(post("signup", { email: `${unique("s")}@example.org`, password: "long-enough-1" }, newAddress()));
    expect(other.status).not.toBe(429);
  });
});

describe("password-reset mail", () => {
  it("sends at most three to one recipient in the window, from any number of addresses, and answers identically", async () => {
    const email = `${unique("victim")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u1", email });
    const bodies: string[] = [];
    for (let i = 0; i < AUTH_MAILS_PER_RECIPIENT + 4; i++) {
      const response = await forgotPassword(post("forgot-password", { email }, newAddress()));
      expect(response.status).toBe(200);
      bodies.push(JSON.stringify(await response.json()));
    }
    expect(h.sendPasswordResetEmail).toHaveBeenCalledTimes(AUTH_MAILS_PER_RECIPIENT);
    expect(new Set(bodies).size).toBe(1);
  });

  it("treats differently-cased spellings of the address as one recipient", async () => {
    const local = unique("case");
    h.findUniqueUser.mockResolvedValue({ id: "u1", email: `${local}@example.org` });
    for (const spelling of [`${local}@example.org`, `${local.toUpperCase()}@Example.org`, `${local}@EXAMPLE.ORG`, `${local}@example.org`, `${local}@example.org`]) {
      await forgotPassword(post("forgot-password", { email: spelling }, newAddress()));
    }
    expect(h.sendPasswordResetEmail).toHaveBeenCalledTimes(AUTH_MAILS_PER_RECIPIENT);
  });

  it("limits requests per address across different recipients", async () => {
    const address = newAddress();
    let last = 0;
    for (let i = 0; i <= SENSITIVE_AUTH_REQUESTS_PER_ADDRESS; i++) {
      last = (await forgotPassword(post("forgot-password", { email: `${unique("r")}@example.org` }, address))).status;
    }
    expect(last).toBe(429);
  });
});

describe("verification mail", () => {
  it("sends at most three to one recipient, and every answer has a readable body", async () => {
    const email = `${unique("unverified")}@example.org`;
    h.findUniqueUser.mockResolvedValue({ id: "u1", email, emailVerified: false });
    for (let i = 0; i < AUTH_MAILS_PER_RECIPIENT + 3; i++) {
      const response = await resendVerification(post("resend-verification", { email }, newAddress()));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true });
    }
    expect(h.sendVerificationEmail).toHaveBeenCalledTimes(AUTH_MAILS_PER_RECIPIENT);
  });
});

describe("verification mail while mail doesn't work", () => {
  it("answers the same for every address, with no error and no claim that a link was sent", async () => {
    const answers: string[] = [];
    const ask = async (user: object | null) => {
      const email = `${unique("mail-down")}@example.org`;
      h.findUniqueUser.mockResolvedValue(user && { ...user, email });
      const response = await resendVerification(post("resend-verification", { email }, newAddress()));
      answers.push(`${response.status} ${JSON.stringify(await response.json())}`);
    };
    await ask({ id: "u1", emailVerified: false });
    h.sendVerificationEmail.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await ask({ id: "u1", emailVerified: false });
    await ask({ id: "u2", emailVerified: true });
    await ask(null);
    expect(h.sendVerificationEmail).toHaveBeenCalledTimes(2);
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toMatch(/^200 /);
    expect(answers[0]).not.toMatch(/\bsent\b/);
  });
});

describe("web sign-in per address", () => {
  it("stops one address trying a password against many accounts", async () => {
    const req = { headers: { "cf-connecting-ip": newAddress() } };
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ADDRESS; i++) {
      expect(await webAuthorize({ email: `${unique("spray")}@example.org`, password: "Winter2026!" }, req)).toBeNull();
    }
    await expect(webAuthorize({ email: `${unique("spray")}@example.org`, password: "Winter2026!" }, req)).rejects.toBeInstanceOf(TooManyAttemptsError);
  });

  it("does not affect another address, and does nothing when no address is known", async () => {
    const blocked = { headers: { "cf-connecting-ip": newAddress() } };
    for (let i = 0; i <= SIGN_IN_ATTEMPTS_PER_ADDRESS; i++) {
      await webAuthorize({ email: `${unique("a")}@example.org`, password: "x" }, blocked).catch(() => null);
    }
    expect(await webAuthorize({ email: `${unique("b")}@example.org`, password: "x" }, { headers: { "cf-connecting-ip": newAddress() } })).toBeNull();
    for (let i = 0; i < SIGN_IN_ATTEMPTS_PER_ADDRESS + 5; i++) {
      expect(await webAuthorize({ email: `${unique("c")}@example.org`, password: "x" }, {})).toBeNull();
    }
  });

  it("reads the address Cloudflare reports in preference to a client-supplied one", () => {
    expect(clientAddressFromHeaders({ "cf-connecting-ip": "198.51.100.9", "x-forwarded-for": "10.0.0.1, 198.51.100.9" })).toBe("198.51.100.9");
    expect(clientAddressFromHeaders({ "x-forwarded-for": "203.0.113.4, 10.0.0.1" })).toBe("10.0.0.1");
    expect(clientAddressFromHeaders({})).toBeUndefined();
    expect(clientAddressFromHeaders(undefined)).toBeUndefined();
  });
});
