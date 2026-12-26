import { afterEach, describe, expect, it, vi } from "vitest";
import { cardDuesRefusal } from "@/lib/card-dues";
import { isCardDuesEnabled } from "@/lib/env";

vi.mock("@/lib/prisma", () => ({ prisma: { organization: { findUnique: async () => ({ primaryVertical: "CHURCH" }) } } }));

// The real setting, not a stand-in: other tests replace isCardDuesEnabled, and
// so nobody noticed that the setting never arrived.
describe("CARD_DUES_ENABLED", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["false", "FALSE", " false ", "0", "no", "flase"])("%j switches dues by card off for every organization", async (value) => {
    vi.stubEnv("CARD_DUES_ENABLED", value);
    expect(isCardDuesEnabled()).toBe(false);
    expect(await cardDuesRefusal("any")).toContain("cash or check");
  });

  it.each([undefined, "", "true", "1"])("%j leaves them on", async (value) => {
    vi.stubEnv("CARD_DUES_ENABLED", value);
    expect(isCardDuesEnabled()).toBe(true);
    expect(await cardDuesRefusal("any")).toBeNull();
  });
});
