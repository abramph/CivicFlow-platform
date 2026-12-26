import { getServerSession } from "next-auth";
import type { Prisma } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { ForbiddenError, requirePermission } from "@/lib/auth-guards";
import { authOptions } from "@/lib/authOptions";
import type { Permission } from "@/lib/rbac";

type Metadata = Record<string, Prisma.InputJsonValue>;

/**
 * Makes a file with personal data for somebody who asked for it, and records
 * who, for which organization, what, and how it ended:
 *   completed  the file was made and handed to the connection. Whether it
 *              arrived can't be known here.
 *   refused    not allowed, or not possible as asked. Nothing was handed out.
 *   failed     something broke. Nothing was handed out.
 * Entries without an outcome are from before December 2026 and may stand for
 * a page that was only opened. A file that can't be recorded is not handed out.
 *
 * Call it from POST only. Links and browsers may load a GET address early.
 */
export async function auditedExport(
  permission: Permission,
  entry: { entityType: string; entityId?: string; metadata?: Metadata },
  make: (organizationId: string, note: (metadata: Metadata) => void) => Promise<Response>
): Promise<Response> {
  let metadata: Metadata = { ...entry.metadata };
  const record = (who: { organizationId: string; userId: string; userEmail?: string | null }, outcome: "completed" | "refused" | "failed") =>
    createAuditEvent({
      organizationId: who.organizationId,
      actorUserId: who.userId,
      actorEmail: who.userEmail,
      action: "export",
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: { ...metadata, outcome },
    });

  let access: Awaited<ReturnType<typeof requirePermission>>;
  try {
    access = await requirePermission(permission, "throw");
  } catch (error) {
    if (error instanceof ForbiddenError) {
      const session = await getServerSession(authOptions);
      if (session?.userId && session.organizationId) {
        await record({ organizationId: session.organizationId, userId: session.userId, userEmail: session.userEmail }, "refused");
      }
    }
    throw error;
  }

  const who = { organizationId: access.organizationId, userId: access.session.userId, userEmail: access.session.userEmail };
  let response: Response;
  try {
    response = await make(access.organizationId, (more) => { metadata = { ...metadata, ...more }; });
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    await record(who, typeof status === "number" && status < 500 ? "refused" : "failed");
    throw error;
  }
  await record(who, response.ok ? "completed" : response.status < 500 ? "refused" : "failed");
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
