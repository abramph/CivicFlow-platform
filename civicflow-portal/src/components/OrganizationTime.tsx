"use client";

import { createContext, useContext } from "react";
import { DEFAULT_TIME_ZONE } from "@/lib/calendar-dates";

const TimeZone = createContext(DEFAULT_TIME_ZONE);

/** Gives client components the organization's time zone, so that they print the
 *  same date on the server and in any browser. */
export function OrganizationTime({ timeZone, children }: { timeZone: string; children: React.ReactNode }) {
  return <TimeZone.Provider value={timeZone}>{children}</TimeZone.Provider>;
}

export const useTimeZone = () => useContext(TimeZone);
