import * as Sentry from "@sentry/nextjs";
import { prisma } from "@/lib/prisma";
import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, z } from "@/lib/validation";
import { createEmailVerificationToken } from "@/lib/auth-tokens";
import { sendVerificationEmail } from "@/lib/mail";
import { countAuthMail, limitSensitiveAuthRequest } from "@/lib/auth-throttle";

const resendSchema = z.object({
  email: z.string().trim().email().max(254),
});

function appBaseUrl(): string {
  return String(process.env.NEXTAUTH_URL || "http://localhost:3000").replace(/\/$/, "");
}

// Always return the same response — never reveal whether the email exists, is
// already verified, or could not be written to just now. The text therefore
// promises nothing: no "sent". Built per request: a Response body can be read once,
// so a shared instance comes back empty after its first use.
function okResponse() {
  return Response.json({
    ok: true,
    message: "If that email is registered and awaiting verification, a new link should arrive within a few minutes. If it doesn't, please try again later or contact support.",
  });
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await limitSensitiveAuthRequest(request);
    if (limited) return limited;

    const input = await parseJsonBody(request, resendSchema);
    const email = input.email.toLowerCase();

    if (!(await countAuthMail(email)).allowed) return okResponse();

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || user.emailVerified) return okResponse();

    const token = await createEmailVerificationToken(user.id);
    const verifyUrl = `${appBaseUrl()}/verify-email?token=${token}`;
    // A mail failure answered with an error would tell a stranger that the
    // address has an account. We learn of it here; the person can ask again.
    try {
      await sendVerificationEmail({ to: email, verifyUrl });
    } catch (error) {
      Sentry.captureException(error);
      console.error(JSON.stringify({ event: "resend_verification_mail_failed", userId: user.id, reason: error instanceof Error ? error.name : "unknown" }));
    }

    return okResponse();
  });
}
