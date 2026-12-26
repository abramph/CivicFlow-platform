import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { StopRecurringGifts } from "@/components/giving/StopRecurringGifts";
import { authOptions } from "@/lib/authOptions";
import { listGiftsOfPerson } from "@/lib/giving/recurring-cancellation";

/** A person's own recurring gifts in every organization, so that they can stop
 * one even when giving is switched off there, its plan has ended or they have
 * left. */
export default async function RecurringGiftsPage() {
  const session = await getServerSession(authOptions);
  if (!session?.userId) redirect("/login");
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-6">
      <h1 className="text-2xl font-bold text-slate-900">Your recurring gifts</h1>
      <p className="text-sm text-slate-600">
        You can stop a recurring gift here at any time. This does not change your membership or dues.
      </p>
      <StopRecurringGifts gifts={await listGiftsOfPerson(session.userId)} />
    </main>
  );
}
