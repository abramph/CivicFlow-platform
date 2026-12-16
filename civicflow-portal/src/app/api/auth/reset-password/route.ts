import bcrypt from "bcryptjs";
import { inPasswordTurn } from "@/lib/one-at-a-time";
import { prisma } from "@/lib/prisma";
import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { checkToken, consumeToken } from "@/lib/auth-tokens";
import { limitSensitiveAuthRequest } from "@/lib/auth-throttle";

const resetSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8).max(128),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const limited = await limitSensitiveAuthRequest(request);
    if (limited) return limited;

    const input = await parseJsonBody(request, resetSchema);

    // Only a working link may take a place in the line for passwords.
    const link = await checkToken(input.token, "password_reset");
    if (!link.ok) throw new ValidationError(link.error);
    // The link is used up only once it is this request's turn.
    const { result, passwordHash } = await inPasswordTurn(async () => {
      const result = await consumeToken(input.token, "password_reset");
      if (!result.ok) throw new ValidationError(result.error);
      return { result, passwordHash: await bcrypt.hash(input.password, 12) };
    }, link.userId);
    await prisma.user.update({
      where: { id: result.userId },
      // Also revokes every outstanding mobile session — a password reset is
      // exactly the scenario where existing tokens should not survive.
      // And every sign-in still waiting for its code: it began with the old password.
      data: {
        passwordHash,
        emailVerified: true,
        mobileTokenVersion: { increment: 1 },
        mfaChallengeTokens: { deleteMany: { type: { in: ["pending", "completion"] } } },
      },
    });

    // Those sessions are gone, so their devices must stop receiving this
    // account's push notifications until someone signs in again.
    await prisma.mobileDeviceToken.deleteMany({ where: { userId: result.userId } });

    return Response.json({ ok: true });
  });
}
