import { withApiErrorHandling } from "@/lib/api-route";
import { requireMobileAuth } from "@/lib/mobile-auth";
import { prisma } from "@/lib/prisma";
import { requireRateLimit } from "@/lib/rate-limit";
import { parseJsonBody, z } from "@/lib/validation";

const bodySchema = z.object({
  platform: z.enum(["ios", "android", "web"]),
  token: z.string().min(1),
  deviceName: z.string().trim().max(200).optional(),
  organizationId: z.string().min(1).optional(),
});

/**
 * POST /api/mobile/register-device
 * Upserts a push token for the calling user's device. organizationId is
 * optional (a token can be global across the user's orgs); when provided it
 * is stored as-is since MobileDeviceToken is just a delivery target, not a
 * data-access boundary — no per-org verification needed here.
 *
 * A push token identifies one physical device, and a device has one signed-in
 * account at a time. Registering it for the caller therefore removes it from
 * any other account, so a previous user's notifications can never reach a
 * device someone else is now signed in on.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const rateLimited = await requireRateLimit({
      scope: "mobile-register-device",
      request,
      limit: 30,
      windowMs: 60_000,
    });
    if (rateLimited) return rateLimited;

    const { userId } = await requireMobileAuth(request);
    const { platform, token, deviceName, organizationId } = await parseJsonBody(request, bodySchema);

    await prisma.mobileDeviceToken.deleteMany({ where: { token, userId: { not: userId } } });

    const row = await prisma.mobileDeviceToken.upsert({
      where: { userId_token: { userId, token } },
      create: { userId, token, platform, deviceName, organizationId },
      update: { platform, deviceName, organizationId, lastSeenAt: new Date() },
    });

    return Response.json({ ok: true, data: row });
  });
}
