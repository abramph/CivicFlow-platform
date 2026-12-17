import { describe, expect, it } from "vitest";
import { buildReceiptEmail } from "@/lib/mail";

const base = {
  to: "dana@example.test",
  organizationName: "Harbor Community Church",
  organizationContact: "office@example.test",
  memberName: "Dana Fictional",
  receiptNumber: "CF-20260301-ABC123",
  date: "March 1, 2026",
};
const link = "https://app.example.test/api/member-portal/receipts/r1/download";

describe("receipt e-mail", () => {
  it("keeps the number and the amount out of the subject and the preview", () => {
    for (const mail of [
      buildReceiptEmail({ ...base, downloadUrl: link }),
      buildReceiptEmail({ ...base, amount: "$75.00" }),
      buildReceiptEmail({ ...base, downloadUrl: link, reminder: true }),
    ]) {
      expect(mail.subject).toBe("Your receipt from Harbor Community Church");
      const preview = mail.html.slice(mail.html.indexOf("display:none"), mail.html.indexOf("<table"));
      for (const opening of [preview, mail.text.slice(0, 160)]) {
        expect(opening).not.toContain("CF-2026");
        expect(opening).not.toContain("$");
      }
    }
  });

  it("says who it is for, who sent it and whom to ask", () => {
    const { text, html } = buildReceiptEmail({ ...base, downloadUrl: link });
    for (const part of ["Dana Fictional", "Harbor Community Church", "March 1, 2026", "CF-20260301-ABC123", "office@example.test", link]) {
      expect(text).toContain(part);
      expect(html).toContain(part);
    }
    expect(text).not.toContain("Amount");
  });

  it("gives the amount and no link to someone who can't sign in", () => {
    const { text, html } = buildReceiptEmail({ ...base, amount: "$75.00" });
    expect(text).toContain("Amount: $75.00");
    expect(`${text}${html}`).not.toMatch(/https?:/);
  });

  it("shows names as plain text, on one line", () => {
    const mail = buildReceiptEmail({ ...base, organizationName: 'A\r\nBcc: x@example.test<img src="x">', memberName: "<script>x</script>", downloadUrl: link });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toMatch(/<img|<script/);
  });
});
