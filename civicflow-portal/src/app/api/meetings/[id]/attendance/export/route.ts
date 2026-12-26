import { withApiErrorHandling } from "@/lib/api-route";
import { auditedExport } from "@/lib/audited-export";
import { prisma } from "@/lib/prisma";
import { csvRow } from "@/lib/csv-safety";
import { formatDateTime, todayIn } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/**
 * For whoever keeps the attendance (attendance:write), like the button that
 * asks for it. The file holds e-mail addresses, notes and reasons, which the
 * list on the screen doesn't show. See auditedExport for why this is not a GET.
 */
export async function POST(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withApiErrorHandling(() => auditedExport("attendance:write", { entityType: "meeting_attendance", entityId: id, metadata: { source: "meeting" } }, async ({ organizationId }, note) => {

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

    note({ count: rows.length });
    const fileName = `unestra-attendance-${meeting.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${todayIn(timeZone)}.csv`;
    return new Response(lines.join("\r\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
      },
    });
  }));
}
