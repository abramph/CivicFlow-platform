import { describe, expect, it } from "vitest";
import { clientAddressFrom, getClientIp } from "@/lib/rate-limit";
import { clientAddressFromHeaders } from "@/lib/auth-throttle";

// Fictional documentation addresses only (RFC 5737).
const req = (headers: Record<string, string>) => new Request("http://localhost/x", { headers });

describe("client address for per-address limits", () => {
  it("uses DigitalOcean's edge header over anything the client sent", () => {
    const r = req({ "do-connecting-ip": "198.51.100.7", "x-forwarded-for": "203.0.113.99, 198.51.100.7", "cf-connecting-ip": "192.0.2.1" });
    expect(getClientIp(r)).toBe("198.51.100.7");
  });

  it("a forged X-Forwarded-For can't pick a new address when the edge header is present", () => {
    const seen = new Set(
      ["203.0.113.1", "203.0.113.2", "203.0.113.3"].map((fake) =>
        getClientIp(req({ "do-connecting-ip": "198.51.100.7", "x-forwarded-for": `${fake}, 198.51.100.7`, "x-real-ip": fake }))
      )
    );
    expect([...seen]).toEqual(["198.51.100.7"]);
  });

  it("falls back to Cloudflare's header, then the forwarding headers (local development)", () => {
    expect(getClientIp(req({ "cf-connecting-ip": "192.0.2.5", "x-forwarded-for": "203.0.113.9" }))).toBe("192.0.2.5");
    expect(getClientIp(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe("203.0.113.9");
    expect(getClientIp(req({ "x-real-ip": "203.0.113.10" }))).toBe("203.0.113.10");
    expect(getClientIp(req({}))).toBe("unknown");
  });

  it("an empty edge header is ignored rather than trusted", () => {
    expect(clientAddressFrom((n) => (n === "do-connecting-ip" ? "  " : n === "x-forwarded-for" ? "203.0.113.4" : null))).toBe("203.0.113.4");
  });

  it("sign-in (plain header object) uses the same order", () => {
    expect(clientAddressFromHeaders({ "do-connecting-ip": "198.51.100.7", "x-forwarded-for": "203.0.113.1" })).toBe("198.51.100.7");
    expect(clientAddressFromHeaders({ "x-forwarded-for": ["203.0.113.1"] })).toBe("203.0.113.1");
    expect(clientAddressFromHeaders({})).toBeUndefined();
  });
});
