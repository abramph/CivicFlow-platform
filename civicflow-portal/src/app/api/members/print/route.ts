import { auditedExport } from "@/lib/audited-export";
import { withApiErrorHandling } from "@/lib/api-route";
import { ForbiddenError } from "@/lib/auth-guards";
import { formatCurrency, formatDate, formatDateTime, formatEnumLabel, formatPersonName } from "@/lib/formatting";
import {
  buildMemberOrderBy,
  buildMemberWhere,
  calculateAge,
  calculateMemberOutstandingDues,
  describeMemberFilters,
  memberExportInclude,
  parseMemberFilters,
} from "@/lib/member-filters";
import { allowedMemberFilters, seesPersonalDetails } from "@/lib/member-visibility";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";

const PRINT_LIMIT = 5000;

const escapeHtml = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`).replace(/&#60;/g, "&lt;").replace(/&#62;/g, "&gt;");

/**
 * The member list as a page to print. It holds as much as an export, so it
 * needs the same permission and is recorded the same way. The entry says the
 * list was made; whether it was then printed can't be known here.
 */
export async function POST(request: Request) {
  return withApiErrorHandling(() => auditedExport("reports:export", { action: "print_view", entityType: "members_print_view", metadata: { printed: "unknown" } }, async ({ organizationId, can }, note) => {
    // Being allowed to export the books is not being allowed to see the members.
    if (!can("members:read")) throw new ForbiddenError("Permission denied: members:read");
    const form = await request.formData().catch(() => null);
    // Without the filters this would be everybody.
    if (!form) return Response.json({ ok: false, error: "The print request could not be read." }, { status: 400 });
    const fields = new URLSearchParams();
    for (const [name, value] of form) if (typeof value === "string") fields.append(name, value);

    const filters = allowedMemberFilters(parseMemberFilters(fields), can);
    const timeZone = await getOrganizationTimeZone(organizationId);
    const where = buildMemberWhere(organizationId, filters, timeZone);
    const [organization, total, members] = await Promise.all([
      prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
      prisma.orgMember.count({ where }),
      prisma.orgMember.findMany({ where, orderBy: buildMemberOrderBy(filters.sort), include: memberExportInclude, take: PRINT_LIMIT }),
    ]);
    const filtersSummary = describeMemberFilters(filters);
    note({ count: members.length, matching: total, filters: filtersSummary });

    type Column = [string, (member: (typeof members)[number]) => unknown];
    const columns: Column[] = [
      ["Name", (member) => formatPersonName(member)],
      ["Status", (member) => formatEnumLabel(member.membershipStatus)],
      ["Category", (member) => member.membershipCategory?.name],
      // Age is for whoever maintains the member records.
      ...(seesPersonalDetails(can) ? [["Age", (member) => calculateAge(member.dateOfBirth, timeZone)] as Column] : []),
      ["Email", (member) => member.email],
      ["Phone", (member) => member.phone],
      ["City", (member) => member.city],
      ["State", (member) => member.state],
      ["ZIP", (member) => member.zipCode],
      ["Join Date", (member) => formatDate(member.joinDate, timeZone, "")],
      ["Delinquent", (member) => (member.isDelinquent ? "Yes" : "No")],
      ...(can("dues:read") ? [["Outstanding", (member) => formatCurrency(calculateMemberOutstandingDues(member))] as Column] : []),
    ];
    // Only scripts carrying this response's number may run; src/proxy.ts chose it.
    const nonce = request.headers.get("content-security-policy")?.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1] ?? "";
    // The network in front of the app (Cloudflare) replaces e-mail addresses in web pages by
    // "[email protected]" and brings them back with a script that may not run here. email_off
    // tells it to leave the list alone; names can't end it early, since they are escaped.
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Filtered Member List</title><style>
body{font:12px system-ui,sans-serif;color:#020617;background:#fff;margin:24px}
h1{font-size:22px;margin:0}p{margin:6px 0}table{border-collapse:collapse;width:100%;margin-top:16px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8f0}th{background:#f1f5f9}
button{float:right;background:#047857;color:#fff;border:0;border-radius:8px;padding:8px 16px;font:600 14px system-ui,sans-serif;cursor:pointer}
@media print{body{margin:0}button{display:none}tr{break-inside:avoid}thead{display:table-header-group}}
</style></head><body>
<!--email_off-->
<button type="button" id="print">Print</button>
<h1>${escapeHtml(organization?.name ?? "Unestra Organization")}</h1>
<p><strong>Filtered Member List</strong></p>
<p>Generated ${escapeHtml(formatDateTime(new Date(), timeZone))}</p>
<p>Filters: ${escapeHtml(filtersSummary)}</p>
${total > PRINT_LIMIT ? `<p><strong>Showing first ${PRINT_LIMIT} of ${total} matching members. Narrow filters for a complete print view.</strong></p>` : ""}
<table><thead><tr>${columns.map(([label]) => `<th>${label}</th>`).join("")}</tr></thead><tbody>
${members.length ? members.map((member) => `<tr>${columns.map(([, value]) => `<td>${escapeHtml(value(member))}</td>`).join("")}</tr>`).join("\n") : `<tr><td colspan="${columns.length}">No members matched the current filters.</td></tr>`}
</tbody></table>
<!--/email_off-->
<script nonce="${nonce}">document.getElementById("print").addEventListener("click", function () { window.print(); });</script>
</body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }));
}
