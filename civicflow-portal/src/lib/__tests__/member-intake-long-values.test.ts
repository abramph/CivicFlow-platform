import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { validateFieldValue } from "@/lib/member-intake/submissions";

const field = (fieldType: string) => ({ fieldType, label: "Field", required: false, options: ["a"] }) as unknown as Parameters<typeof validateFieldValue>[0];

describe("intake form answers", () => {
  it.each(["EMAIL", "PHONE", "DATE", "NUMBER", "TEXT", "TEXTAREA", "SELECT"])("handles a very long %s answer at once", (type) => {
    const started = performance.now();
    for (const text of [`a@${".".repeat(900_000)}@`, "1".repeat(900_000), `${" ".repeat(900_000)}!`]) {
      try {
        validateFieldValue(field(type), text);
      } catch {
        // Refused, as it should be.
      }
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("still accepts an email address and refuses a wrong one", () => {
    expect(validateFieldValue(field("EMAIL"), " Pat@Example.org ")).toBe("pat@example.org");
    expect(() => validateFieldValue(field("EMAIL"), "pat@example")).toThrow("valid email address");
  });
});
