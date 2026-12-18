import Link from "next/link";
import { PUBLIC_UNAVAILABLE_MESSAGE } from "@/lib/subscription-gate";

/** Where a member lands when their organization's Unestra access is suspended or ended. */
export default function MemberUnavailablePage() {
  return (
    <main className="mx-auto max-w-lg space-y-4 px-6 py-16 text-center">
      <h1 className="text-xl font-semibold text-slate-950">Temporarily unavailable</h1>
      <p className="text-sm text-slate-600">{PUBLIC_UNAVAILABLE_MESSAGE}</p>
      <Link href="/m/all-organizations" className="block text-sm font-medium text-emerald-700 hover:underline">
        View your other organizations
      </Link>
      {/* A donor can always see and stop their own recurring gifts, even while
          the organization's Unestra subscription is suspended (that page
          needs only the donor's own sign-in). */}
      <Link href="/m/recurring-gifts" className="block text-sm font-medium text-emerald-700 hover:underline">
        See or stop your recurring gifts
      </Link>
    </main>
  );
}
