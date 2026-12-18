import Link from "next/link";
import { PUBLIC_UNAVAILABLE_MESSAGE } from "@/lib/subscription-gate";

/** Where a member lands when their organization's Unestra access is suspended or ended. */
export default function MemberUnavailablePage() {
  return (
    <main className="mx-auto max-w-lg space-y-4 px-6 py-16 text-center">
      <h1 className="text-xl font-semibold text-slate-950">Temporarily unavailable</h1>
      <p className="text-sm text-slate-600">{PUBLIC_UNAVAILABLE_MESSAGE}</p>
      <Link href="/m/all-organizations" className="text-sm font-medium text-emerald-700 hover:underline">
        View your other organizations
      </Link>
    </main>
  );
}
