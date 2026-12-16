import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));

import { POST as attachments } from "@/app/api/attachments/route";
import { POST as governance } from "@/app/api/governance-documents/route";
import { POST as migration } from "@/app/api/migration/upload/route";
import { POST as reportPayment } from "@/app/api/mobile/report-payment/route";

beforeEach(() => void vi.stubEnv("CIVICFLOW_USE_MEMORY_RATE_LIMITER", "1"));

describe("an upload from somebody who isn't signed in", () => {
  it.each([
    ["attachments", attachments],
    ["governance documents", governance],
    ["migration", migration],
    ["payment reports", reportPayment],
  ])("is refused without reading it: %s", async (_, post) => {
    const form = new FormData();
    form.set("file", new File(["x"], "a.pdf"));
    const request = new Request("https://portal.test/", { method: "POST", body: form });
    expect((await post(request)).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });
});
