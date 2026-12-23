import Link from "next/link";
import { OpenInAppBanner } from "@/components/app/OpenInAppBanner";
import { filterPayableMethods, PayableMethodsList } from "@/components/app/PayableMethodsList";
import { formatCurrency, formatDate, formatEnumLabel } from "@/lib/formatting";
import { getGatedMemberWebSession } from "@/lib/member-web-session";
import { duesCreditCents } from "@/lib/dues-ledger";
import { outstandingDuesCents } from "@/lib/dues-outstanding";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { prisma } from "@/lib/prisma";

export default async function MemberDuesPage({ searchParams }: { searchParams: Promise<{ org?: string }> }) {
  const { org } = await searchParams;
  const memberSession = await getGatedMemberWebSession(org);

  if (!memberSession) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 p-6">
        <OpenInAppBanner deepLink="dues" title="Your Dues Status" />
      </div>
    );
  }

  const account = { organizationId: memberSession.organizationId, memberId: memberSession.memberId };
  const timeZone = await getOrganizationTimeZone(memberSession.organizationId);
  const [charges, outstandingCents, creditCents, paymentMethods] = await Promise.all([
    prisma.duesCharge.findMany({
      where: { organizationId: memberSession.organizationId, memberId: memberSession.memberId },
      orderBy: { dueDate: "desc" },
      include: { duesAccount: { select: { name: true } } },
      take: 50,
    }),
    outstandingDuesCents(account),
    duesCreditCents(account),
    prisma.paymentMethodConfig.findMany({
      where: { organizationId: memberSession.organizationId, isActive: true },
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
    }),
  ]);

  const outstanding = outstandingCents / 100;
  const payableMethods = filterPayableMethods(paymentMethods);

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-6">
      <h1 className="text-2xl font-bold text-slate-900">Dues Status</h1>
      <div className="rounded-xl border border-slate-200 bg-white p-6">
        <p className="text-sm text-slate-600">Outstanding Balance</p>
        <p className="text-3xl font-bold text-slate-900">{formatCurrency(outstanding)}</p>
        {creditCents > 0 && <p className="mt-1 text-sm text-slate-700">Credit on your account: {formatCurrency(creditCents / 100)}. The treasurer can use it for a charge.</p>}
        <Link href="/m/report-payment" className="mt-4 inline-block rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700">
          Report a Payment
        </Link>
        <Link href="/m/make-payment" className="mt-2 block text-sm font-medium text-emerald-700 hover:underline">
          Pay dues in advance, or contribute to a campaign or event →
        </Link>
      </div>

      <PayableMethodsList methods={payableMethods} />

      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3"><h2 className="text-sm font-semibold text-slate-900">Charges</h2></div>
        <div className="divide-y divide-slate-100">
          {charges.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-slate-600">No dues charges on file.</p>
          ) : (
            charges.map((charge) => (
              <div key={charge.id} className="px-4 py-3 text-sm">
                <p className="font-semibold text-slate-900">{charge.duesAccount.name}</p>
                <p className="text-slate-600">Due {formatDate(charge.dueDate, timeZone)} · {formatEnumLabel(charge.status)}</p>
                <p className="text-slate-800">{formatCurrency(charge.amountDue)} due · {formatCurrency(charge.amountPaid)} paid</p>
              </div>
            ))
          )}
        </div>
      </div>
    </main>
  );
}
