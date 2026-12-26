import { requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { csvRow } from "@/lib/csv-safety";
import { formatDateTime, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * Same permission as the roster (attendance:read) — an export is just the
 * roster in a downloadable form, so it must not be reachable by anyone who
 * couldn't already view the roster on-screen.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiErrorHandling(async () => {
    const { session, organizationId } = await requirePermission("attendance:read", "throw");
    const { id } = await params;

    const meeting = await prisma.meeting.findFirst({ where: { id, organizationId } });
    if (!meeting) return Response.json({ ok: false, error: "Meeting not found" }, { status: 404 });

    const rows = await prisma.attendanceRecord.findMany({
      where: { organizationId, meetingId: id },
      include: { member: { select: { firstName: true, lastName: true, email: true } } },
      orderBy: [{ member: { lastName: "asc" } }, { member: { firstName: "asc" } }],
    });

    const header = csvRow([
      "First Name",
      "Last Name",
      "Email",
      "Status",
      "Method",
      "Checked In At",
      "Checked Out At",
      "Correction Reason",
      "Notes",
    ]);
    const timeZone = await getOrganizationTimeZone(organizationId);
    const lines = [header, ...rows.map((row) =>
      csvRow([
        row.member.firstName,
        row.member.lastName,
        row.member.email ?? "",
        row.attendanceStatus,
        row.method,
        formatDateTime(row.checkInTime, timeZone, ""),
        formatDateTime(row.checkOutTime, timeZone, ""),
        row.correctionReason ?? "",
        row.notes ?? "",
      ])
    )];

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "export",
      entityType: "meeting_attendance",
      entityId: id,
      metadata: { count: rows.length },
    });

    const fileName = `unestra-attendance-${meeting.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${todayIn(timeZone)}.csv`;
    return new Response(lines.join("\r\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
      },
    });
  });
}
