import { createHash } from "node:crypto";
import { applyRateLimit } from "@/lib/rate-limit";

/**
 * Attempt limits that follow the ACCOUNT, not the network address.
 *
 * Per-address limits (the middleware's, and the mobile sign-in route's) stop
 * one client hammering the service, but an attacker who rotates addresses is
 * never slowed by them. Until 2026-12 nothing limited how many passwords
 * could be tried against one account on the web sign-in, or how many
 * six-digit codes could be tried against one pending two-factor challenge.
 * These limits close that. They are deliberately fixed windows, not a
 * permanent lock: an attacker can delay a victim's sign-in by at most the
 * window, and cannot lock them out indefinitely.
 *
 * Web and mobile share each budget (same scope, same key), so switching
 * between them does not reset it. Keys are hashed so that no e-mail address
 * or user id is stored in the rate-limit store.
 *
 * Counts every attempt, successful or not — a person signing in normally
 * uses one.
 */

export const SIGN_IN_ATTEMPTS_PER_ACCOUNT = 10;
export const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;
export const MFA_ATTEMPTS_PER_ACCOUNT = 5;
export const MFA_WINDOW_MS = 10 * 60 * 1000;

export class TooManyAttemptsError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    // The message is what NextAuth hands the sign-in form as `result.error`.
    super("TooManyAttempts");
    this.name = "TooManyAttemptsError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function hashed(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// applyRateLimit() only reads the request to derive a client address when no
// explicit key is given; these limits always give one.
const NO_REQUEST = new Request("http://internal.invalid/");

export interface ThrottleDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** One password attempt against the account with this e-mail address. */
export async function countSignInAttempt(email: string): Promise<ThrottleDecision> {
  const normalized = email.trim().toLowerCase();
  const result = await applyRateLimit({
    scope: "auth-signin-account",
    request: NO_REQUEST,
    key: hashed(normalized),
    limit: SIGN_IN_ATTEMPTS_PER_ACCOUNT,
    windowMs: SIGN_IN_WINDOW_MS,
  });
  return { allowed: result.allowed, retryAfterSeconds: result.retryAfterSeconds };
}

/** One second-factor code attempt against this user. */
export async function countMfaAttempt(userId: string): Promise<ThrottleDecision> {
  const result = await applyRateLimit({
    scope: "auth-mfa-account",
    request: NO_REQUEST,
    key: hashed(userId),
    limit: MFA_ATTEMPTS_PER_ACCOUNT,
    windowMs: MFA_WINDOW_MS,
  });
  return { allowed: result.allowed, retryAfterSeconds: result.retryAfterSeconds };
}

export function tooManyAttemptsResponse(retryAfterSeconds: number): Response {
  return Response.json(
    { ok: false, error: "Too many attempts. Please wait a few minutes and try again.", retryAfterSeconds },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } }
  );
}
