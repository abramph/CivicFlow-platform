/**
 * The caller's network address, from headers in order of trust.
 *
 * Production runs on DigitalOcean App Platform, whose edge sets
 * DO-Connecting-IP to the real client address. The left-most X-Forwarded-For
 * entry can come from the client, so it is only a last resort (with
 * X-Real-IP) for local development and other hosts. CF-Connecting-IP is
 * second.
 */
export const CLIENT_ADDRESS_HEADERS = ["do-connecting-ip", "cf-connecting-ip"] as const;

export function clientAddressFrom(read: (name: string) => string | null | undefined): string {
  for (const name of CLIENT_ADDRESS_HEADERS) {
    const value = read(name)?.split(",")[0]?.trim();
    if (value) return value;
  }
  const forwarded = read("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return read("x-real-ip")?.trim() || "unknown";
}

export function getClientIp(request: Request): string {
  return clientAddressFrom((name) => request.headers.get(name));
}
