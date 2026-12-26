import bcrypt from "bcryptjs";
import { inPasswordTurn } from "@/lib/one-at-a-time";
import { prisma } from "@/lib/prisma";
import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { createEmailVerificationToken } from "@/lib/auth-tokens";
import { sendVerificationEmail } from "@/lib/mail";
import { limitSensitiveAuthRequest } from "@/lib/auth-throttle";

const signupSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(100).optional(),
});

function appBaseUrl(): string {
  return String(process.env.NEXTAUTH_URL || "http://localhost:3000").replace(/\/$/, "");
}

/**
 * Creates the personal account only — no organization. An organization
 * (with its immutable primaryVertical) is created separately, after login,
 * via /onboarding/organization: see docs/vertical-organization-onboarding.md.
 * This used to create an Organization + OrganizationMembership + OrgSettings
 * inline here, which meant every signup silently defaulted to the
 * COMMUNITY vertical without ever asking — the exact thing PR #39 fixes.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await limitSensitiveAuthRequest(request);
    if (limited) return limited;

    const input = await parseJsonBody(request, signupSchema);
    const email = input.email.toLowerCase();

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ValidationError("An account with this email already exists.");
    }

    const passwordHash = await inPasswordTurn(() => bcrypt.hash(input.password, 12));

    const user = await prisma.user.create({
      data: {
        email,
        displayName: input.displayName?.trim() || null,
        passwordHash,
        emailVerified: false,
      },
    });

    // The account exists from here on, so a failed e-mail isn't a failed
    // sign-up: the form offers to send the link again.
    const emailSent = await createEmailVerificationToken(user.id)
      .then((token) => sendVerificationEmail({ to: email, verifyUrl: `${appBaseUrl()}/verify-email?token=${token}` }))
      .then(() => true)
      .catch((error) => {
        console.error(JSON.stringify({ event: "signup_verification_mail_failed", userId: user.id, reason: error instanceof Error ? error.name : "unknown" }));
        return false;
      });

    return Response.json(
      { ok: true, emailSent, message: emailSent ? "Account created. Check your email to verify." : "Account created, but the email could not be sent." },
      { status: 201 }
    );
  });
}
