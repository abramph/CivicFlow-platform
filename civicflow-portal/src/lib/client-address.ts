import { isIP } from "node:net";

/**
 * The caller's network address, for per-address limits, from headers in
 * order of trust.
 *
 * 1. DO-Connecting-IP: set by DigitalOcean App Platform's edge to the real
 *    client address.
 * 2. CF-Connecting-IP: set by Cloudflare.
 *    Either is used only if it is one well-formed address; anything else
 *    (a list, a name, junk) is ignored rather than trusted.
 * 3. Otherwise the RIGHT-most well-formed X-Forwarded-For entry, which is
 *    the one the nearest proxy added. A client can only put entries to the
 *    left of it, so it can't choose this value while any proxy sits in
 *    front of the app (always true on App Platform).
 * 4. Then X-Real-IP, then a fixed shared key.
 *
 * The left-most X-Forwarded-For entry is never used: it is whatever the
 * client sent.
 */
export const CLIENT_ADDRESS_HEADERS = ["do-connecting-ip", "cf-connecting-ip"] as const;

function singleAddress(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= 64 && isIP(trimmed) ? trimmed : null;
}

export const UNKNOWN_CLIENT_ADDRESS = "unknown";

export function clientAddressFrom(read: (name: string) => string | null | undefined): string {
  for (const name of CLIENT_ADDRESS_HEADERS) {
    const trusted = singleAddress(read(name));
    if (trusted) return trusted;
  }
  const hops = (read("x-forwarded-for") ?? "").split(",").slice(-20);
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i].trim();
    if (hop === "") continue;
    // The nearest proxy's entry is the last one; if that isn't an address,
    // nothing further left can be trusted either.
    return singleAddress(hop) ?? UNKNOWN_CLIENT_ADDRESS;
  }
  return singleAddress(read("x-real-ip")) ?? UNKNOWN_CLIENT_ADDRESS;
}

export function getClientIp(request: Request): string {
  return clientAddressFrom((name) => request.headers.get(name));
}
