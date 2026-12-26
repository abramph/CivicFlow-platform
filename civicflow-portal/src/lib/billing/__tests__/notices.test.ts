import { describe, expect, it } from "vitest";
import { inGrace, nextGrace } from "@/lib/billing/grace";
import { BILLING_NOTICE_KINDS, decideNotice, renderBillingNotice } from "@/lib/billing/notices";

const DAY = 86_400_000;
const t0 = new Date("2026-12-01T15:00:00Z");
const at = (days: number) => new Date(t0.getTime() + days * DAY);

describe("grace rules", () => {
  it("starts once, at the first failure after a paid period", () => {
    const first = nextGrace("past_due", { status: "active", graceEndsAt: null, paymentFailedAt: null }, t0);
    expect(first.started).toEqual({ graceEndsAt: at(7), paymentFailedAt: t0 });
    const again = nextGrace("past_due", { status: "past_due", ...first.data }, at(2));
    expect(again.started).toBeNull();
    expect(again.data.graceEndsAt).toEqual(at(7));
  });

  it("Stripe giving up (unpaid) keeps the same grace end; it doesn't cut it short or extend it", () => {
    const { data } = nextGrace("past_due", { status: "active", graceEndsAt: null, paymentFailedAt: null }, t0);
    const unpaid = nextGrace("unpaid", { status: "past_due", ...data }, at(4));
    expect(unpaid.data.graceEndsAt).toEqual(at(7));
    expect(inGrace({ status: "unpaid", graceEndsAt: unpaid.data.graceEndsAt }, at(5))).toBe(true);
    expect(inGrace({ status: "unpaid", graceEndsAt: unpaid.data.graceEndsAt }, at(7))).toBe(false);
  });

  it("payment reports a recovery; cancellation reports an end; neither leaves grace behind", () => {
    const previous = { status: "past_due", graceEndsAt: at(7), paymentFailedAt: t0 };
    expect(nextGrace("active", previous, at(2))).toMatchObject({ data: { graceEndsAt: null, paymentFailedAt: null }, recovered: { paymentFailedAt: t0 }, ended: null });
    expect(nextGrace("cancelled", previous, at(2))).toMatchObject({ data: { graceEndsAt: null }, recovered: null, ended: { paymentFailedAt: t0 } });
  });

  it("an organization already outstanding without a grace record gets none", () => {
    expect(nextGrace("past_due", { status: "past_due", graceEndsAt: null, paymentFailedAt: null }, t0).started).toBeNull();
    expect(nextGrace("unpaid", { status: "past_due", graceEndsAt: null, paymentFailedAt: null }, t0).started).toBeNull();
  });
});

describe("whether a due e-mail may still be sent", () => {
  const stored = { status: "past_due", paymentFailedAt: t0, graceEndsAt: at(7) };
  const notice = (kind: (typeof BILLING_NOTICE_KINDS)[number], dueDays: number) => ({ kind, paymentFailedAt: t0, dueAt: at(dueDays) });

  it("sends reminders only while Stripe and our records agree the same renewal is unpaid and grace runs", () => {
    expect(decideNotice(notice("REMINDER_DAY_3", 3), stored, "past_due", at(3.01), false)).toEqual({ send: true });
    expect(decideNotice(notice("REMINDER_DAY_3", 3), stored, "active", at(3.01), false)).toMatchObject({ send: false, reason: "stripe_status_active" });
    expect(decideNotice(notice("REMINDER_DAY_3", 3), { ...stored, paymentFailedAt: at(1) }, "past_due", at(3.01), false)).toMatchObject({ send: false, retry: true });
    expect(decideNotice(notice("FINAL_REMINDER_DAY_6", 6), { ...stored, graceEndsAt: at(5) }, "past_due", at(6.01), false)).toMatchObject({ send: false, reason: "grace_already_over" });
  });

  it("sends the suspension notice only once the grace is over and the payment still outstanding", () => {
    expect(decideNotice(notice("GRACE_EXPIRED", 7), stored, "unpaid", at(7.01), false)).toEqual({ send: true });
    expect(decideNotice(notice("GRACE_EXPIRED", 7), stored, "active", at(7.01), false)).toMatchObject({ send: false });
    expect(decideNotice(notice("GRACE_EXPIRED", 7), { ...stored, graceEndsAt: at(8) }, "past_due", at(7.01), false)).toMatchObject({ send: false, retry: true });
  });

  it("confirms a recovery only when paid at Stripe and someone was told of the failure", () => {
    expect(decideNotice(notice("PAYMENT_RECOVERED", 2), stored, "active", at(2), true)).toEqual({ send: true });
    expect(decideNotice(notice("PAYMENT_RECOVERED", 2), stored, "active", at(2), false)).toMatchObject({ send: false, reason: "no_failure_notice_was_sent" });
    expect(decideNotice(notice("PAYMENT_RECOVERED", 2), stored, "past_due", at(2), true)).toMatchObject({ send: false });
  });

  it("never sends anything more than a day late", () => {
    for (const kind of BILLING_NOTICE_KINDS) {
      expect(decideNotice(notice(kind, 0), stored, kind === "PAYMENT_RECOVERED" ? "active" : "past_due", at(1.01), true)).toMatchObject({ send: false, reason: "too_late" });
    }
  });
});

describe("e-mail text", () => {
  const input = { organizationName: "Oak Ridge PTA", graceEndsAt: at(7), timeZone: "America/Chicago", billingUrl: "https://app.example/settings/billing", supportEmail: "support@example" };

  it.each(BILLING_NOTICE_KINDS)("%s names the organization, links billing and support, and carries no amounts or card details", (kind) => {
    const { subject, text } = renderBillingNotice(kind, input);
    expect(subject).toContain("Oak Ridge PTA");
    expect(text).toContain("Hello Oak Ridge PTA Administrator,");
    expect(text).toContain("https://app.example/settings/billing");
    // The first e-mail keeps the approved wording, which names Unestra Support without an address.
    expect(text).toContain(kind === "PAYMENT_FAILED" ? "please contact Unestra Support." : "support@example");
    expect(`${subject}\n${text}`).not.toMatch(/\$|\bcard\b|\d{4}\s*$|free plan/im);
  });

  it("shows the grace end with date, time and zone in the organization's time zone", () => {
    expect(renderBillingNotice("PAYMENT_FAILED", input).text).toContain("Grace period ends: December 8, 2026 at 9:00 AM CST");
  });

  it("falls back to UTC for an unknown time zone", () => {
    expect(renderBillingNotice("PAYMENT_FAILED", { ...input, timeZone: "Not/AZone" }).text).toContain("at 3:00 PM UTC");
  });

  it("the first e-mail is the approved template word for word, with only its placeholders filled in", () => {
    // As approved by the owner on 18 December 2026.
    const approved =
      "Hello [Organization Name] Administrator, We were unable to process your recent Unestra subscription renewal. To avoid interrupting your organization's activities, we have automatically applied a seven-day grace period. Your existing subscription features will remain available during this period. Grace period ends: [Date and Time] Please review your billing information and resolve the payment issue before the grace period expires. Manage your subscription: [Secure Billing Link] If payment remains outstanding when the grace period expires, your organization's subscription access will be temporarily suspended. Your existing organizational records will remain preserved, and applicable subscription access will be restored upon successful payment. If you need assistance, please contact Unestra Support. Thank you for choosing Unestra. The Unestra Team APH Technologies LLC getunestra.com";
    const { text } = renderBillingNotice("PAYMENT_FAILED", input);
    const ends = /Grace period ends: (.+)/.exec(text)![1];
    const filled = approved
      .replace("[Organization Name]", input.organizationName)
      .replace("[Date and Time]", ends)
      .replace("[Secure Billing Link]", input.billingUrl);
    expect(text.replace(/\s+/g, " ").trim()).toBe(filled);
  });

  it("the first e-mail follows the approved wording", () => {
    const { text } = renderBillingNotice("PAYMENT_FAILED", input);
    for (const line of [
      "We were unable to process your recent Unestra subscription renewal.",
      "To avoid interrupting your organization's activities, we have automatically applied a seven-day grace period. Your existing subscription features will remain available during this period.",
      "Please review your billing information and resolve the payment issue before the grace period expires.",
      "If payment remains outstanding when the grace period expires, your organization's subscription access will be temporarily suspended. Your existing organizational records will remain preserved, and applicable subscription access will be restored upon successful payment.",
      "Thank you for choosing Unestra.",
      "The Unestra Team",
      "APH Technologies LLC",
      "getunestra.com",
    ]) {
      expect(text).toContain(line);
    }
  });
});
