import { createAuditEvent } from "@/lib/audit";
import { requireSuperAdmin } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { csvCell } from "@/lib/csv-safety";
import { getDataHealthFindings } from "@/lib/platform-operations/data-health";
import { PLATFORM_TIME_ZONE, todayIn } from "@/lib/calendar-dates";

function exportDateStamp() {
  return todayIn(PLATFORM_TIME_ZONE).replace(/-/g, "");
}

/** GET: CSV export of every current data-health finding, across every organization. Read-only — this route never modifies data, mirroring the tool's own "detect, never repair" rule. */
export async function GET() {
  return withApiErrorHandling(async () => {
    const { session } = await requireSuperAdmin("throw");

    const findings = await getDataHealthFindings();

    const headers = ["Severity", "Finding", "Detail", "Affected Entity Type", "Affected Entity Id", "Affected Entity Label", "Link"];
    const rows = findings.map((f) => [
      f.severity,
      f.title,
      f.explanation,
      f.affectedEntity?.type ?? "",
      f.affectedEntity?.id ?? "",
      f.affectedEntity?.label ?? "",
      f.href,
    ]);
    const csv = [headers.join(","), ...rows.map((row) => row.map(csvCell).join(","))].join("\r\n");

    await createAuditEvent({ organizationId: null, actorUserId: session.userId, actorEmail: session.userEmail, action: "data_health.exported", entityType: "DataHealthFinding", metadata: { format: "csv", count: rows.length } });

    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="unestra-data-health-${exportDateStamp()}.csv"`,
      },
    });
  });
}
