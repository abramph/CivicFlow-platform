import { withApiErrorHandling } from "@/lib/api-route";
import { requireMobileAuth } from "@/lib/mobile-auth";
import { prisma } from "@/lib/prisma";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  deviceToken: z.string().optional(),
});

/**
 * Secure logout: bumps mobileTokenVersion, which immediately invalidates
 * every outstanding access/refresh token for this user — not just the
 * current device's. Because every device of the account is signed out by
 * that bump, every push token of the account is removed too: a signed-out
 * device must not keep receiving the account's notifications. A device that
 * signs in again re-registers its token.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { userId } = await requireMobileAuth(request);
    // deviceToken is still accepted for older app versions; it is covered by
    // the account-wide removal below.
    await parseJsonBody(request, bodySchema);

    await prisma.mobileDeviceToken.deleteMany({ where: { userId } });

    await prisma.user.update({
      where: { id: userId },
      data: { mobileTokenVersion: { increment: 1 } },
    });

    return Response.json({ ok: true });
  });
}
