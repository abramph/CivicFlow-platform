import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { prisma } from "@/lib/prisma";
import { totpGenerateSecret, totpKeyUri } from "@/lib/totp";
import { withApiErrorHandling } from "@/lib/api-route";
import QRCode from "qrcode";
import { randomBytes } from "crypto";
import bcrypt from "bcryptjs";
import { inPasswordTurn } from "@/lib/one-at-a-time";

const ALREADY_ON = "Two-step sign-in is already on. Switch it off before setting it up again.";

export async function GET() {
  return withApiErrorHandling(async () => {
    const session = await getServerSession(authOptions);
    if (!session?.userId) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Otherwise opening this address would replace a second factor in use,
    // without the password that switching it off asks for.
    const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { mfaEnabled: true } });
    if (user?.mfaEnabled) {
      return Response.json({ error: ALREADY_ON }, { status: 400 });
    }

    const secret = totpGenerateSecret();
    const email = session.userEmail ?? session.userId;
    const otpauthUrl = totpKeyUri(email, "Unestra", secret);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 200, margin: 2 });

    // Generate 8 backup codes (8 hex chars each)
    const backupCodes = Array.from({ length: 8 }, () =>
      randomBytes(4).toString("hex").toUpperCase()
    );
    const hashedBackupCodes = await inPasswordTurn(async () => {
      const hashed: string[] = [];
      for (const code of backupCodes) hashed.push(await bcrypt.hash(code, 10));
      return hashed;
    }, session.userId);

    // Persist secret + hashed backup codes; mfaEnabled stays false until confirmed
    // Again only while it is off: it may have been switched on meanwhile.
    const saved = await prisma.user.updateMany({
      where: { id: session.userId!, mfaEnabled: false },
      data: { mfaSecret: secret, mfaBackupCodes: hashedBackupCodes },
    });
    if (saved.count !== 1) return Response.json({ error: ALREADY_ON }, { status: 400 });

    return Response.json({ secret, qrCodeDataUrl, backupCodes });
  });
}
