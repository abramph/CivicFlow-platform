import { createHash } from "node:crypto";
import { clientAddressFromHeaders, countSignInAttempt, countSignInAttemptFromAddress, TooManyAttemptsError } from "@/lib/auth-throttle";
import type { NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { EMAIL_NOT_VERIFIED } from "@/lib/email-not-verified";
import { inPasswordTurn } from "@/lib/one-at-a-time";
import { prisma } from "@/lib/prisma";
import { getEffectivePermissions } from "@/lib/role-permissions";
import { resolveActiveOrganization, getUserOrgMemberships } from "@/lib/org-context";
import { sessionSecret } from "@/lib/session-secret";
import { getPlatformAccessForUser } from "@/lib/platform-access";
import { resolveImpersonationOverlay } from "@/lib/impersonation";
import { resolveEffectiveVertical } from "@/lib/organization-experience";

/**
 * Resolves every identity-dependent session field for a given userId.
 * Extracted so the session() callback can call it once for the real user
 * and, when a valid impersonation overlay is active, a second time for the
 * target user instead — the exact same derivation either way, so an
 * impersonated session is indistinguishable from that user's own real
 * session to every downstream permission check.
 */
/**
 * Ties a sign-in to the password it was made with, so that a password reset
 * ends every browser session, as it already ends the phone sessions. A cookie
 * without it (from before this existed) has to sign in once more. Step 3's
 * session versions will replace this.
 */
export function passwordMark(passwordHash: string): string {
  return createHash("sha256").update(`session:${passwordHash}`).digest("base64url").slice(0, 22);
}

async function resolveSessionIdentity(userId: string) {
  const [active, organizations, user, platformAccess] = await Promise.all([
    resolveActiveOrganization(userId),
    getUserOrgMemberships(userId),
    prisma.user.findUnique({ where: { id: userId }, select: { email: true, deletedAt: true } }),
    getPlatformAccessForUser(userId),
  ]);
  // Account deletion (submission-blocker sprint, 2026-08): the JWT itself is
  // stateless and keeps validating until it expires, but every session read
  // re-derives identity from the DB right here — so a deleted account's
  // outstanding JWT becomes practically unauthenticated on the very next
  // request, the same way a permission/role revocation already does above.
  if (!user || user.deletedAt) {
    return { active: null, organizations: [], user: null, platformAccess: { hasPlatformAccess: false, platformRoles: [] }, permissions: [], primaryVertical: null, enabledLabFeatures: [] };
  }
  const permissions = active?.organizationId && active?.role ? await getEffectivePermissions(active.organizationId, active.role) : [];
  const activeOrgRecord = active?.organizationId
    ? await prisma.organization.findUnique({ where: { id: active.organizationId }, select: { primaryVertical: true } })
    : null;
  // Effective vertical (see resolveEffectiveVertical) — what the client
  // should actually build navigation/dashboard/terminology from, not
  // necessarily the raw stored classification.
  const primaryVertical =
    active?.organizationId && activeOrgRecord
      ? await resolveEffectiveVertical(active.organizationId, activeOrgRecord.primaryVertical)
      : null;
  // ENABLED Unestra Labs features for the active org -- see the
  // enabledLabFeatures doc comment in next-auth.d.ts.
  const enabledLabFeatures = active?.organizationId
    ? (
        await prisma.organizationLabFeature.findMany({
          where: { organizationId: active.organizationId, status: "ENABLED" },
          select: { featureKey: true },
        })
      ).map((f) => f.featureKey)
    : [];
  return { active, organizations, user, platformAccess, permissions, primaryVertical, enabledLabFeatures };
}

export const authOptions: NextAuthOptions = {
  secret: sessionSecret(),
  session: {
    strategy: "jwt",
  },
  pages: {
    signIn: "/login",
  },
  providers: [
    // ── SaaS: email + password ──
    CredentialsProvider({
      id: "saas-credentials",
      name: "Unestra",
      credentials: {
        email:    { label: "Email",    type: "email"    },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, req) {
        const email    = String(credentials?.email    ?? "").trim().toLowerCase();
        const password = String(credentials?.password ?? "");
        if (!email || !password) return null;

        // Per-address limit first, so one address trying a password against
        // many accounts is stopped without spending those accounts' budgets.
        const fromAddress = await countSignInAttemptFromAddress(clientAddressFromHeaders(req?.headers));
        if (!fromAddress.allowed) throw new TooManyAttemptsError(fromAddress.retryAfterSeconds);

        // Per-account attempt limit, counted before the password is looked
        // at and whether or not the account exists (so the response does not
        // reveal which addresses have accounts). See src/lib/auth-throttle.ts.
        const attempt = await countSignInAttempt(email);
        if (!attempt.allowed) throw new TooManyAttemptsError(attempt.retryAfterSeconds);

        const user = await prisma.user.findUnique({ where: { email } });
        if (!user || user.deletedAt) return null;

        const valid = await inPasswordTurn(() => bcrypt.compare(password, user.passwordHash));
        if (!valid) return null;

        if (!user.emailVerified && process.env.NODE_ENV === "production") throw new Error(EMAIL_NOT_VERIFIED);

        // If MFA is enabled, return a pending state instead of a full session.
        if (user.mfaEnabled) {
          await prisma.mfaChallengeToken.deleteMany({
            where: { userId: user.id, expiresAt: { lt: new Date() } },
          });
          const pendingToken = await prisma.mfaChallengeToken.create({
            data: {
              userId: user.id,
              type: "pending",
              expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            },
          });
          return {
            id: "mfa-pending",
            mfaPending: true,
            mfaUserId: user.id,
            mfaTokenId: pendingToken.id,
          } as never;
        }

        const membership = await prisma.organizationMembership.findFirst({
          where:   { userId: user.id },
          orderBy: { joinedAt: "asc" },
          include: { organization: { select: { status: true } } },
        });

        const activeOrg =
          membership?.organization?.status === "active" ? membership : null;

        return {
          id:             user.id,
          email:          user.email,
          displayName:    user.displayName,
          passwordMark:   passwordMark(user.passwordHash),
          organizationId: activeOrg?.organizationId ?? null,
          role:           activeOrg?.role           ?? null,
        };
      },
    }),

    // ── MFA completion: exchange a short-lived completion token for a full session ──
    CredentialsProvider({
      id: "mfa-complete",
      name: "MFA Complete",
      credentials: {
        completionToken: { label: "Completion Token", type: "text" },
      },
      async authorize(credentials) {
        const tokenValue = String(credentials?.completionToken ?? "").trim();
        if (!tokenValue) return null;

        const record = await prisma.mfaChallengeToken.findUnique({
          where: { token: tokenValue },
        });

        if (!record || record.type !== "completion" || record.expiresAt < new Date()) {
          if (record) await prisma.mfaChallengeToken.delete({ where: { id: record.id } }).catch(() => {});
          return null;
        }

        await prisma.mfaChallengeToken.delete({ where: { id: record.id } });

        const user = await prisma.user.findUnique({ where: { id: record.userId } });
        if (!user) return null;

        const membership = await prisma.organizationMembership.findFirst({
          where:   { userId: user.id },
          orderBy: { joinedAt: "asc" },
          include: { organization: { select: { status: true } } },
        });

        const activeOrg = membership?.organization?.status === "active" ? membership : null;

        return {
          id:             user.id,
          email:          user.email,
          displayName:    user.displayName,
          passwordMark:   passwordMark(user.passwordHash),
          organizationId: activeOrg?.organizationId ?? null,
          role:           activeOrg?.role           ?? null,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        const u = user as {
          mfaPending?: boolean;
          mfaUserId?: string;
          mfaTokenId?: string;
          organizationId?: string | null;
          role?: string | null;
          passwordMark?: string;
        };

        if (u.mfaPending) {
          return {
            ...token,
            mfaPending: true,
            mfaUserId: u.mfaUserId,
            mfaTokenId: u.mfaTokenId,
            // Clear any previous full-session data
            userId: undefined,
            userEmail: undefined,
            organizationId: undefined,
            role: undefined,
          };
        }

        // Clear MFA pending state on successful full login
        token.mfaPending = false;
        token.mfaUserId = undefined;
        token.mfaTokenId = undefined;

        if (u.organizationId !== undefined) {
          token.userId         = user.id;
          token.userEmail      = user.email ?? "";
          token.organizationId = u.organizationId ?? null;
          token.role           = u.role as typeof token.role ?? null;
          token.passwordMark   = u.passwordMark;
        }
      }
      return token;
    },

    async session({ session, token }) {
      if (token.mfaPending) {
        session.mfaPending = true;
        session.mfaUserId  = token.mfaUserId;
        session.mfaTokenId = token.mfaTokenId;

        // Lets the MFA page show a countdown and proactively detect expiry,
        // instead of the user only finding out via a failed Verify/Text-me
        // submission (which is how this was silently confusing before).
        if (token.mfaTokenId) {
          const challenge = await prisma.mfaChallengeToken.findUnique({
            where: { id: String(token.mfaTokenId) },
            select: { expiresAt: true },
          });
          session.mfaChallengeExpiresAt = challenge?.expiresAt?.toISOString() ?? null;
        }

        return session;
      }

      if (token.userId) {
        const realUserId = String(token.userId);
        // Real, JWT-signed identity — token.userId is NEVER overwritten by
        // impersonation, only this derived session view is. See
        // src/lib/impersonation.ts's module doc comment for why that's the
        // property that keeps this safe.
        const overlay = await resolveImpersonationOverlay(realUserId);
        const effectiveUserId = overlay?.targetUserId ?? realUserId;
        // Always the real person's password, also while they act as a member.
        const signedInAs = await prisma.user.findUnique({ where: { id: realUserId }, select: { passwordHash: true } });
        const current = !!signedInAs && token.passwordMark === passwordMark(signedInAs.passwordHash);
        const identity = await resolveSessionIdentity(effectiveUserId);

        // Account deletion: resolveSessionIdentity returns a null user for
        // a deleted (or otherwise vanished) account. Treat exactly like no
        // token.userId at all — session.userId itself must go away, not
        // just organizationId/permissions, so a stale JWT for a deleted
        // account can't be used as a bare "I'm logged in" identity by any
        // endpoint that only checks session.userId.
        // The same for a sign-in made with a password that was changed since.
        if (!identity.user || !current) {
          session.userId = undefined;
          session.userEmail = undefined;
          session.organizationId = null;
          session.primaryVertical = null;
          session.role = null;
          session.hasPlatformAccess = false;
          session.platformRoles = [];
          session.permissions = [];
          session.enabledLabFeatures = [];
          session.impersonation = undefined;
          return session;
        }

        session.userId = effectiveUserId;
        session.userEmail = identity.user?.email ?? (overlay ? overlay.targetEmail : String(token.userEmail || ""));
        session.organizationId = identity.active?.organizationId ?? null;
        session.orgName = identity.active?.organizationName ?? null;
        session.primaryVertical = identity.primaryVertical;
        session.role = identity.active?.role ?? null;
        session.memberId = identity.active?.memberId ?? null;
        session.organizations = identity.organizations;
        // Global, active-organization-independent — resolved fresh here on
        // every session read (never persisted in the JWT) so a revocation
        // takes effect on the next request instead of lingering. Resolved
        // for effectiveUserId, so an impersonated session never inherits
        // the real admin's platform access.
        session.hasPlatformAccess = identity.platformAccess.hasPlatformAccess;
        session.platformRoles = identity.platformAccess.platformRoles;
        session.permissions = identity.permissions;
        session.enabledLabFeatures = identity.enabledLabFeatures;
        session.impersonation = overlay
          ? {
              active: true,
              actorUserId: overlay.actorUserId,
              actorEmail: overlay.actorEmail,
              actorDisplayName: overlay.actorDisplayName,
              targetUserId: overlay.targetUserId,
              targetDisplayName: overlay.targetDisplayName,
              targetEmail: overlay.targetEmail,
              organizationId: overlay.organizationId,
              organizationName: overlay.organizationName,
              startedAt: overlay.startedAt,
              reason: overlay.reason,
            }
          : undefined;
      } else {
        session.userId = token.userId;
        session.userEmail = token.userEmail;
        session.organizationId = token.organizationId ?? null;
        session.primaryVertical = null;
        session.role = token.role ?? null;
        session.hasPlatformAccess = false;
        session.platformRoles = [];
        session.permissions = [];
        session.enabledLabFeatures = [];
        session.impersonation = undefined;
      }

      return session;
    },
  },
};
