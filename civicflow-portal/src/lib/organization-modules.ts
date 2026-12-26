import type { OrganizationVertical } from "@prisma/client";

/**
 * Which financial modules each organization type gets (owner decision,
 * 2026-12-18). The single place the server decides this: pages, API routes,
 * mobile routes and jobs ask here, keyed on the organization's stored
 * `primaryVertical` — set at sign-up and changeable only by a platform
 * administrator (audited), never by the organization or the client.
 *
 * Giving (tithes, offerings, funds, recurring contributions, contribution
 * receipts, annual giving statements, the public giving page) is a church
 * feature. Fundraising (campaigns, payment links, event payments) is a
 * separate module that every organization type keeps.
 *
 * "default" means set up automatically at onboarding; "available" means an
 * organization may set it up deliberately; "unavailable" means the server
 * refuses it.
 */
export type ModuleState = "default" | "available" | "unavailable";

export type FinancialModule =
  | "giving"
  | "membershipDues"
  | "fundraising"
  | "eventPayments"
  | "financialReporting";

const MODULES: Record<OrganizationVertical, Record<FinancialModule, ModuleState>> = {
  CHURCH: {
    giving: "available",
    // Voluntary contributions, not dues: never created at onboarding. A
    // church may still set up a dues category on purpose.
    membershipDues: "available",
    fundraising: "default",
    eventPayments: "default",
    financialReporting: "default",
  },
  UNION: {
    giving: "unavailable",
    membershipDues: "default",
    fundraising: "default",
    eventPayments: "default",
    financialReporting: "default",
  },
  PTA: {
    giving: "unavailable",
    membershipDues: "default",
    fundraising: "default",
    eventPayments: "default",
    financialReporting: "default",
  },
  COMMUNITY: {
    giving: "unavailable",
    membershipDues: "default",
    fundraising: "default",
    eventPayments: "default",
    financialReporting: "default",
  },
  HOA: {
    giving: "unavailable",
    membershipDues: "default",
    fundraising: "default",
    eventPayments: "default",
    financialReporting: "default",
  },
};

export function moduleState(vertical: OrganizationVertical, module: FinancialModule): ModuleState {
  // An unknown type gets nothing optional: fail closed.
  return MODULES[vertical]?.[module] ?? "unavailable";
}

/** The church Giving module may exist for this organization type at all. */
export function givingAllowedFor(vertical: OrganizationVertical): boolean {
  return moduleState(vertical, "giving") !== "unavailable";
}

/** Onboarding sets up default dues categories only where dues are a default. */
export function duesCreatedAtOnboarding(vertical: OrganizationVertical): boolean {
  return moduleState(vertical, "membershipDues") === "default";
}

export function financialModulesFor(vertical: OrganizationVertical): Record<FinancialModule, ModuleState> {
  return { ...(MODULES[vertical] ?? {
    giving: "unavailable",
    membershipDues: "unavailable",
    fundraising: "unavailable",
    eventPayments: "unavailable",
    financialReporting: "unavailable",
  }) };
}
