import { describe, expect, it } from "vitest";
import { duesCreatedAtOnboarding, financialModulesFor, givingAllowedFor, moduleState } from "@/lib/organization-modules";
import { classifyDeletionFailure, HOLD_EXPLANATION } from "@/lib/account-deletion-review";

describe("financial modules by organization type (owner decision 2026-12-18)", () => {
  it("Giving is for churches only", () => {
    expect(givingAllowedFor("CHURCH")).toBe(true);
    for (const v of ["UNION", "PTA", "COMMUNITY", "HOA"] as const) expect(givingAllowedFor(v)).toBe(false);
  });
  it("every type keeps fundraising, event payments and financial reporting", () => {
    for (const v of ["CHURCH", "UNION", "PTA", "COMMUNITY", "HOA"] as const) {
      expect(moduleState(v, "fundraising")).toBe("default");
      expect(moduleState(v, "eventPayments")).toBe("default");
      expect(moduleState(v, "financialReporting")).toBe("default");
    }
  });
  it("dues are set up at onboarding for every type except churches, which may add them on purpose", () => {
    expect(duesCreatedAtOnboarding("CHURCH")).toBe(false);
    expect(moduleState("CHURCH", "membershipDues")).toBe("available");
    for (const v of ["UNION", "PTA", "COMMUNITY", "HOA"] as const) expect(duesCreatedAtOnboarding(v)).toBe(true);
  });
  it("an unknown type gets nothing optional", () => {
    expect(givingAllowedFor("SOMETHING_NEW" as never)).toBe(false);
    expect(Object.values(financialModulesFor("SOMETHING_NEW" as never)).every((s) => s === "unavailable")).toBe(true);
  });
});

describe("why an account deletion is held", () => {
  it.each([
    ["account_not_this_organizations", "INCORRECT_ACCOUNT"],
    ["provider_unavailable:account_invalid", "DISCONNECTED_ACCOUNT"],
    ["cancel_failed:StripePermissionError", "INSUFFICIENT_PERMISSIONS"],
    ["cancel_failed:http_403", "INSUFFICIENT_PERMISSIONS"],
    ["cancel_failed:api_connection_error", "TEMPORARY_FAILURE"],
    ["cancel_failed:rate_limit", "TEMPORARY_FAILURE"],
    ["provider_unavailable:unknown_error", "TEMPORARY_FAILURE"],
    ["setup_not_checked:stripe_unavailable", "PENDING_CREATION"],
    ["renewal_invoices_not_stopped", "UNRESOLVED_PAYMENT"],
    ["unexpected_status:past_due", "UNRESOLVED_PAYMENT"],
  ])("%s → %s", (reason, category) => {
    expect(classifyDeletionFailure(reason)).toBe(category);
    expect(HOLD_EXPLANATION[classifyDeletionFailure(reason)]).toBeTruthy();
  });
});
