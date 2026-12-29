import { redirect } from "next/navigation";
import { buildMemberFilterQuery } from "@/lib/member-filters";

/** Old bookmarks. The printable list is made by a button on the member list: see api/members/print. */
export default async function MembersPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  redirect(`/members?${buildMemberFilterQuery(await searchParams)}`);
}
