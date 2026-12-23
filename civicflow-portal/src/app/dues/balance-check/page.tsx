import Link from "next/link";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import { requirePermission } from "@/lib/auth-guards";
import { checkDuesBalances, type BalanceCheckRow } from "@/lib/dues-balance-check";
import { formatCurrency, formatDateTime } from "@/lib/formatting";
import { getOrganizationTimeZone } from "@/lib/organization-time";

const money = (cents: number) => formatCurrency(cents / 100);

/** Finance only. Shows differences; changes nothing. */
export default async function DuesBalanceCheckPage() {
  const { organizationId } = await requirePermission("dues:write");
  const [check, timeZone] = await Promise.all([checkDuesBalances(organizationId), getOrganizationTimeZone(organizationId)]);
  const total = (pick: (row: BalanceCheckRow) => number) => money(check.rows.reduce((sum, row) => sum + pick(row), 0));

  return (
    <main className="space-y-6">
      <PageHeader
        title="Dues Balance Check"
        description="Every balance worked out again from the recorded charges, payments, corrections, adjustments and credit. Nothing is changed by this page."
        actions={[{ href: "/dues", label: "Back to Dues" }, { href: "/dashboard", label: "Back to Dashboard" }]}
      />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Accounts checked" value={check.accounts} helper={formatDateTime(check.checkedAt, timeZone)} />
        <StatCard label="Accounts with differences" value={check.withDifferences.length} />
        <StatCard label="Still owed" value={total((row) => row.owedCents)} />
        <StatCard label="Credit" value={total((row) => row.creditCents)} />
      </div>

      <SectionCard title="Differences" description="Where a stored figure isn't what the records add up to. Look into each before correcting anything.">
        {check.withDifferences.length === 0 ? (
          <p className="text-sm text-slate-700">Everything agrees.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-700">
                <tr><th className="px-4 py-3">Household or member</th><th className="px-4 py-3">What</th><th className="px-4 py-3">Stored</th><th className="px-4 py-3">Worked out</th></tr>
              </thead>
              <tbody>
                {check.withDifferences.flatMap((row) =>
                  row.differences.map((difference, index) => (
                    <tr key={`${row.memberId}-${index}`} className="border-t border-slate-100 text-slate-900">
                      <td className="px-4 py-3"><Link href={`/members/${row.memberId}`} className="text-emerald-700 hover:underline">{row.name}</Link></td>
                      <td className="px-4 py-3"><Link href={difference.href} className="text-emerald-700 hover:underline">{difference.what}</Link></td>
                      <td className="px-4 py-3">{difference.stored}</td>
                      <td className="px-4 py-3">{difference.computed}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <SectionCard title="All accounts" description="Charged, less adjustments, less what was received and kept, plus credit, is what is still owed.">
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-700">
              <tr>
                {["Household or member", "Charged", "Adjusted", "Received", "Refunded or reversed", "Still owed", "Credit"].map((label) => <th key={label} className="px-4 py-3">{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {check.rows.map((row) => (
                <tr key={row.memberId} className="border-t border-slate-100 text-slate-900">
                  <td className="px-4 py-3"><Link href={`/members/${row.memberId}`} className="text-emerald-700 hover:underline">{row.name}</Link></td>
                  {[row.chargedCents, row.adjustedCents, row.receivedCents, row.returnedCents, row.owedCents, row.creditCents].map((cents, index) => (
                    <td key={index} className="px-4 py-3">{money(cents)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>
    </main>
  );
}
