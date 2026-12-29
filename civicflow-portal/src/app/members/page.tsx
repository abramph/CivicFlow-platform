import Link from "next/link";
import { requirePermission } from "@/lib/auth-guards";
import {
  buildMemberFilterQuery,
  buildMemberOrderBy,
  buildMemberWhere,
  hasActiveMemberFilters,
  memberSortOptions,
  parseMemberFilters,
} from "@/lib/member-filters";
import { prisma } from "@/lib/prisma";
import { allowedMemberFilters, seesPersonalDetails } from "@/lib/member-visibility";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import { StatusBadge } from "@/components/app/StatusBadge";
import { BulkInviteToAppButton } from "@/components/forms/BulkInviteToAppButton";
import { formatDate, formatPersonName, formatText } from "@/lib/formatting";
import { getOrganizationEntitlements } from "@/lib/plan-gate";
import { getVerticalTerminology, getEmptyStateCopy } from "@/lib/vertical-terminology";
import { getOrganizationTimeZone } from "@/lib/organization-time";

export default async function MembersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { organizationId, can, session } = await requirePermission("members:read");
  const timeZone = await getOrganizationTimeZone(organizationId);
  const terminology = getVerticalTerminology(session.primaryVertical ?? "COMMUNITY");
  const canExport = can("reports:export");
  const canInviteBulk = can("members:write");
  const resolvedSearchParams = await searchParams;
  // Age, birth date and gender are for whoever maintains the member records.
  const showPersonal = seesPersonalDetails(can);
  const filters = allowedMemberFilters(parseMemberFilters(resolvedSearchParams), can);
  const where = buildMemberWhere(organizationId, filters, timeZone);

  const [members, membershipCategories, duesCategories, totalMembers, activeMembers, delinquentMembers, terminatedMembers, entitlements] = await Promise.all([
    prisma.orgMember.findMany({
      where,
      orderBy: buildMemberOrderBy(filters.sort),
      include: {
        membershipCategory: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      take: 200,
    }),
    prisma.category.findMany({
      where: {
        organizationId,
        type: "MEMBERSHIP",
      },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
      },
    }),
    prisma.category.findMany({
      where: { organizationId, type: "DUES" },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.orgMember.count({
      where: { organizationId },
    }),
    prisma.orgMember.count({
      where: {
        organizationId,
        membershipStatus: "active",
      },
    }),
    prisma.orgMember.count({
      // Delinquency is only a meaningful, mutually-exclusive-with-Terminated
      // bucket for active members -- membershipStatus: "active" is required
      // here, same convention as report-builder.ts's DELINQUENT_MEMBER_ROSTER
      // and the existing reports page count. isDelinquent is never cleared on
      // termination (see member-lifecycle.ts), so a terminated member who was
      // delinquent when terminated would otherwise be double-counted here.
      where: { organizationId, membershipStatus: "active", isDelinquent: true },
    }),
    prisma.orgMember.count({
      where: { organizationId, membershipStatus: "terminated" },
    }),
    getOrganizationEntitlements(organizationId),
  ]);

  const isFiltered = hasActiveMemberFilters(filters);

  return (
    <main className="space-y-6">
      <PageHeader
        title={terminology.memberPlural}
        description={`Desktop-style ${terminology.memberPlural.toLowerCase()} directory with organization-scoped search, location filters, category filters, and quick access to each ${terminology.member.toLowerCase()} profile.`}
        actions={[
          { href: "/members/new", label: `New ${terminology.member}`, tone: "primary" },
          { href: "/dashboard", label: "Back to Dashboard" },
        ]}
      />

      <div className="grid gap-4 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label={`Filtered ${terminology.memberPlural}`} value={members.length} />
        <StatCard label="All Members" value={totalMembers} />
        <StatCard label="Active Members" value={activeMembers} />
        <StatCard label="Delinquent" value={delinquentMembers} />
        <StatCard label="Terminated" value={terminatedMembers} />
        <StatCard label="Membership Categories" value={membershipCategories.length} />
      </div>

      <SectionCard title="Filter Members" description="Search by contact information and narrow the list by status, category, and location.">
        <form className="grid gap-4 md:grid-cols-2 xl:grid-cols-4" action="/members" method="get">
          <label className="space-y-2 text-sm font-medium text-slate-900 xl:col-span-2">
            <span>Search name, email, or phone</span>
            <input
              name="search"
              defaultValue={filters.search}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Membership status</span>
            <select
              name="membershipStatus"
              defaultValue={filters.membershipStatus}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            >
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="pending">Pending</option>
              <option value="inactive">Inactive</option>
              <option value="deactivated">Deactivated</option>
              <option value="retired">Retired</option>
              <option value="suspended">Suspended</option>
              <option value="terminated">Terminated</option>
            </select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Membership category</span>
            <select
              name="membershipCategoryId"
              defaultValue={filters.membershipCategoryId}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            >
              <option value="">All categories</option>
              {membershipCategories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Dues plan</span>
            <select name="duesCategoryId" defaultValue={filters.duesCategoryId} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200">
              <option value="">All dues plans</option>
              {duesCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>City</span>
            <input
              name="city"
              defaultValue={filters.city}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>State</span>
            <input
              name="state"
              defaultValue={filters.state}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>ZIP code</span>
            <input
              name="zipCode"
              defaultValue={filters.zipCode}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>County</span>
            <input
              name="county"
              defaultValue={filters.county}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Country</span>
            <input name="country" defaultValue={filters.country} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
          </label>

          {showPersonal ? (
            <>
              <label className="space-y-2 text-sm font-medium text-slate-900">
                <span>Gender</span>
                <input name="gender" defaultValue={filters.gender} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
              </label>

              <label className="space-y-2 text-sm font-medium text-slate-900">
                <span>Age min</span>
                <input name="ageMin" type="number" min="0" defaultValue={filters.ageMin} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
              </label>

              <label className="space-y-2 text-sm font-medium text-slate-900">
                <span>Age max</span>
                <input name="ageMax" type="number" min="0" defaultValue={filters.ageMax} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
              </label>

              <label className="space-y-2 text-sm font-medium text-slate-900">
                <span>DOB start</span>
                <input name="dobStart" type="date" defaultValue={filters.dobStart} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
              </label>

              <label className="space-y-2 text-sm font-medium text-slate-900">
                <span>DOB end</span>
                <input name="dobEnd" type="date" defaultValue={filters.dobEnd} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
              </label>
            </>
          ) : null}

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Join start</span>
            <input name="joinStart" type="date" defaultValue={filters.joinStart} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Join end</span>
            <input name="joinEnd" type="date" defaultValue={filters.joinEnd} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200" />
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Has email</span>
            <select name="hasEmail" defaultValue={filters.hasEmail} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"><option value="">Any</option><option value="yes">Yes</option><option value="no">No</option></select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Has phone</span>
            <select name="hasPhone" defaultValue={filters.hasPhone} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"><option value="">Any</option><option value="yes">Yes</option><option value="no">No</option></select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Outstanding dues</span>
            <select name="hasOutstandingDues" defaultValue={filters.hasOutstandingDues} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"><option value="">Any</option><option value="yes">Yes</option></select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Delinquency</span>
            <select name="delinquency" defaultValue={filters.delinquency} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200">
              <option value="">Any</option>
              <option value="delinquent">Delinquent only</option>
              <option value="not-delinquent">Not delinquent</option>
            </select>
          </label>

          <label className="space-y-2 text-sm font-medium text-slate-900">
            <span>Sort by</span>
            <select
              name="sort"
              defaultValue={filters.sort}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-2 focus:ring-emerald-200"
            >
              {memberSortOptions.filter((option) => showPersonal || option.value !== "age").map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <div className="flex flex-wrap items-end gap-3 xl:col-span-3">
            <button
              type="submit"
              className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800"
            >
              Apply Filters
            </button>
            <Link
              href="/members"
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50"
            >
              Reset Filters
            </Link>
            {canExport ? (
              <>
                <button type="submit" form="member-export" name="format" value="csv" className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50">
                  Export CSV
                </button>
                <button type="submit" form="member-export" name="format" value="xlsx" className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50">
                  Export Excel/XLSX
                </button>
                {entitlements.features.pdfExport ? (
                  <button type="submit" form="member-export" name="format" value="pdf" className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50">
                    Export PDF
                  </button>
                ) : (
                  <span
                    role="note"
                    aria-label="Export PDF — not included in your current plan. Upgrade in Billing Settings."
                    title="Not included in your current plan — upgrade in Billing Settings"
                    className="cursor-not-allowed rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-400"
                  >
                    Export PDF (upgrade required)
                  </span>
                )}
                <button type="submit" form="member-export" formAction="/api/members/print" formTarget="_blank" className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50">
                  Print View
                </button>
              </>
            ) : null}
            {canInviteBulk ? <BulkInviteToAppButton filters={filters} /> : null}
            {isFiltered ? (
              <p className="text-sm text-slate-700">Filtered results are scoped to your current organization only.</p>
            ) : null}
          </div>
        </form>
        {canExport ? (
          <form id="member-export" method="post" action="/api/members/export">
            {[...new URLSearchParams(buildMemberFilterQuery(resolvedSearchParams))].map(([name, value]) => (
              <input key={name} type="hidden" name={name} value={value} />
            ))}
          </form>
        ) : null}
      </SectionCard>

      <SectionCard title="Member Directory" description="Select a member to review profile details, dues history, contribution history, and quick actions.">
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-700">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3">Location</th>
                <th className="px-4 py-3">Email / Phone</th>
                <th className="px-4 py-3">Joined</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody>
              {members.length === 0 ? (
                <tr>
                  <td className="px-4 py-6 text-center text-slate-600" colSpan={6}>
                    {isFiltered
                      ? `No ${terminology.memberPlural.toLowerCase()} matched the current filters.`
                      : getEmptyStateCopy(session.primaryVertical ?? "COMMUNITY", "members")}
                  </td>
                </tr>
              ) : (
                members.map((member) => (
                  <tr key={member.id} className="border-t border-slate-100">
                    <td className="px-4 py-3 text-slate-950">
                      <Link
                        href={`/members/${member.id}`}
                        className="font-semibold text-emerald-700 hover:underline"
                      >
                        {formatPersonName(member)}
                      </Link>
                      {member.householdName ? (
                        <p className="mt-1 text-xs text-slate-700">{member.householdName}</p>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-slate-900">
                      {formatText(member.membershipCategory?.name, "No category")}
                    </td>
                    <td className="px-4 py-3 text-slate-900">
                      {[member.city, member.state, member.zipCode].filter(Boolean).join(", ") || "No location"}
                      {member.county ? <p className="text-xs text-slate-700">{member.county} County</p> : null}
                    </td>
                    <td className="px-4 py-3 text-slate-900">
                      <p>{formatText(member.email, "No email")}</p>
                      <p className="text-xs text-slate-700">{formatText(member.phone, "No phone")}</p>
                    </td>
                    <td className="px-4 py-3 text-slate-900">{formatDate(member.joinDate, timeZone)}</td>
                    <td className="px-4 py-3 text-slate-900">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge status={member.membershipStatus} />
                        {member.membershipStatus === "active" && member.isDelinquent ? <StatusBadge status="delinquent" label="Delinquent" /> : null}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </SectionCard>
    </main>
  );
}
