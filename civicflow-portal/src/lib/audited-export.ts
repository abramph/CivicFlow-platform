import { getServerSession } from "next-auth";
import type { Prisma } from "@prisma/client";
import { createAuditEvent } from "@/lib/audit";
import { requirePermission } from "@/lib/auth-guards";
import { authOptions } from "@/lib/authOptions";
import type { Permission } from "@/lib/rbac";

type Metadata = Record<string, Prisma.InputJsonValue>;
type Access = Awaited<ReturnType<typeof requirePermission>>;

/** Errors that mean "no" (permission, plan, expired subscription) rather than "broken". */
const isRefusal = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status < 500;
};

/**
 * Makes a file with personal data for somebody who asked for it, and records
 * who, for which organization, what, and how it ended:
 *   completed  the file was made and handed to the connection. Whether it
 *              arrived can't be known here.
 *   refused    not allowed, or not possible as asked. Nothing was handed out.
 *   failed     something broke. Nothing was handed out.
 * Only a completed one has the action "export"; the others are named
 * "export.refused" and "export.failed", because most lists show the action alone.
 * A list made for printing is named "print_view" instead of "export".
 * Entries without an outcome are from before December 2026 and may stand for
 * a page that was only opened. A file that can't be recorded is not handed out.
 *
 * Call it from POST only. Links and browsers may load a GET address early.
 */
export async function auditedExport(
  permission: Permission,
  entry: { action?: string; entityType: string; entityId?: string; metadata?: Metadata },
  make: (access: Access, note: (metadata: Metadata) => void) => Promise<Response>
): Promise<Response> {
  const action = entry.action ?? "export";
  let metadata: Metadata = { ...entry.metadata };
  const record = (who: { organizationId: string; userId: string; userEmail?: string | null }, outcome: "completed" | "refused" | "failed") =>
    createAuditEvent({
      organizationId: who.organizationId,
      actorUserId: who.userId,
      actorEmail: who.userEmail,
      action: outcome === "completed" ? action : `${action}.${outcome}`,
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: { ...metadata, outcome },
    });

  // Nothing is handed out in these cases, so what went wrong first matters more
  // than an entry that can't be written.
  const recordProblem = (...args: Parameters<typeof record>) =>
    record(...args).catch((error) => console.error(JSON.stringify({ event: "export_audit_failed", entityType: entry.entityType, outcome: args[1], error: error instanceof Error ? error.name : "unknown" })));

  let access: Access;
  try {
    access = await requirePermission(permission, "throw");
  } catch (error) {
    if (isRefusal(error)) {
      const session = await getServerSession(authOptions).catch(() => null);
      if (session?.userId && session.organizationId) {
        await recordProblem({ organizationId: session.organizationId, userId: session.userId, userEmail: session.userEmail }, "refused");
      }
    }
    throw error;
  }

  const who = { organizationId: access.organizationId, userId: access.session.userId, userEmail: access.session.userEmail };
  let response: Response;
  try {
    response = await make(access, (more) => { metadata = { ...metadata, ...more }; });
  } catch (error) {
    await recordProblem(who, isRefusal(error) ? "refused" : "failed");
    throw error;
  }
  await record(who, response.ok ? "completed" : response.status < 500 ? "refused" : "failed");
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
