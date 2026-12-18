import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyRateLimit, clientAddressFrom, getClientIp } from "@/lib/rate-limit";
import { clientAddressFromHeaders } from "@/lib/auth-throttle";

// Fictional documentation addresses only (RFC 5737 / RFC 3849).
const req = (headers: Record<string, string>) => new Request("http://localhost/x", { headers });
const EDGE = "198.51.100.7"; // what the hosting edge reports / appends

describe("client address: legitimate requests", () => {
  it("uses DigitalOcean's header", () => {
    expect(getClientIp(req({ "do-connecting-ip": EDGE, "x-forwarded-for": EDGE }))).toBe(EDGE);
  });
  it("accepts IPv6 addresses", () => {
    expect(getClientIp(req({ "do-connecting-ip": "2001:db8::42" }))).toBe("2001:db8::42");
  });
  it("prefers DigitalOcean's header to Cloudflare's", () => {
    expect(getClientIp(req({ "do-connecting-ip": EDGE, "cf-connecting-ip": "192.0.2.1" }))).toBe(EDGE);
  });
});

describe("client address: spoofed forwarding headers", () => {
  it("a forged X-Forwarded-For can't pick the address when the trusted header is present", () => {
    const seen = new Set(["203.0.113.1", "203.0.113.2", "203.0.113.3"].map((fake) =>
      getClientIp(req({ "do-connecting-ip": EDGE, "x-forwarded-for": `${fake}, ${EDGE}`, "x-real-ip": fake }))));
    expect([...seen]).toEqual([EDGE]);
  });
  it("with no trusted header, the client's own (left-most) entries are never used", () => {
    const seen = new Set(["203.0.113.1", "203.0.113.2", "203.0.113.3"].map((fake) =>
      getClientIp(req({ "x-forwarded-for": `${fake}, ${EDGE}`, "x-real-ip": fake }))));
    expect([...seen]).toEqual([EDGE]);
  });
  it("many forged entries don't change the answer", () => {
    const forged = Array.from({ length: 50 }, (_, i) => `203.0.113.${i}`).join(", ");
    expect(getClientIp(req({ "x-forwarded-for": `${forged}, ${EDGE}` }))).toBe(EDGE);
  });
});

describe("client address: missing or malformed trusted headers", () => {
  it("ignores a trusted header that is empty, a list, a name or junk", () => {
    for (const bad of ["", "  ", `203.0.113.5, ${EDGE}`, "attacker.example", "not-an-ip", "999.1.1.1", "x".repeat(200)]) {
      expect(getClientIp(req({ "do-connecting-ip": bad, "x-forwarded-for": `203.0.113.9, ${EDGE}` }))).toBe(EDGE);
    }
  });
  it("a malformed nearest entry gives the fixed shared key, never an entry further left", () => {
    expect(getClientIp(req({ "x-forwarded-for": "203.0.113.9, garbage" }))).toBe("unknown");
    expect(getClientIp(req({ "x-forwarded-for": `203.0.113.9, ${EDGE}, ` }))).toBe(EDGE); // trailing empty entry skipped
  });
  it("falls back to X-Real-IP, then a fixed key, only when nothing else exists", () => {
    expect(getClientIp(req({ "x-real-ip": "192.0.2.9" }))).toBe("192.0.2.9");
    expect(getClientIp(req({ "x-real-ip": "junk" }))).toBe("unknown");
    expect(getClientIp(req({}))).toBe("unknown");
  });
  it("the reader is shared with sign-in", () => {
    expect(clientAddressFrom((n) => (n === "do-connecting-ip" ? EDGE : null))).toBe(EDGE);
    expect(clientAddressFromHeaders({ "x-forwarded-for": [`203.0.113.1, ${EDGE}`] })).toBe(EDGE);
    expect(clientAddressFromHeaders({})).toBeUndefined();
  });
});

describe("per-address limit under spoofing (in-memory store)", () => {
  const previous = process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER;
  beforeAll(() => { process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1"; });
  afterAll(() => { process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = previous; });

  async function burst(scope: string, headersFor: (i: number) => Record<string, string>) {
    const results: boolean[] = [];
    for (let i = 0; i < 12; i += 1) {
      results.push((await applyRateLimit({ scope, request: req(headersFor(i)), limit: 8, windowMs: 60_000 })).allowed);
    }
    return results.filter(Boolean).length;
  }

  it("a new forged address on every request is still stopped after 8", async () => {
    expect(await burst(`t-do-${Date.now()}`, (i) => ({ "do-connecting-ip": EDGE, "x-forwarded-for": `203.0.113.${i}, ${EDGE}` }))).toBe(8);
    expect(await burst(`t-xff-${Date.now()}`, (i) => ({ "x-forwarded-for": `203.0.113.${i}, ${EDGE}` }))).toBe(8);
    expect(await burst(`t-bad-${Date.now()}`, (i) => ({ "do-connecting-ip": `junk${i}`, "x-forwarded-for": `203.0.113.${i}, ${EDGE}` }))).toBe(8);
  });

  it("two different real visitors keep separate allowances", async () => {
    const scope = `t-two-${Date.now()}`;
    expect(await burst(scope, () => ({ "do-connecting-ip": "198.51.100.20" }))).toBe(8);
    expect(await burst(scope, () => ({ "do-connecting-ip": "198.51.100.21" }))).toBe(8);
  });
});
