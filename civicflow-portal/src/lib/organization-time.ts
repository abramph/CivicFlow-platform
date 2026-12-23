import { cache } from "react";
import { usableTimeZone } from "@/lib/calendar-dates";
import { prisma } from "@/lib/prisma";

/** The organization's own time zone, read once per page. See calendar-dates.ts. */
export const getOrganizationTimeZone = cache(async (organizationId: string | null | undefined): Promise<string> => {
  if (!organizationId) return usableTimeZone(null);
  const settings = await prisma.orgSettings.findUnique({ where: { organizationId }, select: { timezone: true } });
  return usableTimeZone(settings?.timezone);
});
