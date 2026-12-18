import { Redis } from "@upstash/redis";

type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
};

type Bucket = {
  count: number;
  resetAt: number;
};

// ── In-memory store (dev / single-instance fallback) ─────────────────────────

const memoryStore = new Map<string, Bucket>();

/**
 * Most counters the memory limiter keeps. Without a ceiling, requests from
 * many different addresses would grow the map until the process ran out of
 * memory. When it is full, finished windows are dropped first, then the
 * oldest counters (a Map keeps insertion order).
 */
export const MEMORY_STORE_MAX_KEYS = 50_000;

function makeRoomInMemoryStore(now: number): void {
  if (memoryStore.size < MEMORY_STORE_MAX_KEYS) return;
  for (const [key, bucket] of memoryStore) {
    if (now >= bucket.resetAt) memoryStore.delete(key);
  }
  for (const key of memoryStore.keys()) {
    if (memoryStore.size < MEMORY_STORE_MAX_KEYS) break;
    memoryStore.delete(key);
  }
}

/** Test seam: how many counters the memory limiter holds. */
export function memoryRateLimitKeyCountForTests(): number {
  return memoryStore.size;
}

function checkMemoryLimit(key: string, limit: number, windowMs: number): RateLimitDecision {
  const now = Date.now();
  const bucket = memoryStore.get(key);

  if (!bucket || now >= bucket.resetAt) {
    if (bucket) memoryStore.delete(key);
    makeRoomInMemoryStore(now);
    memoryStore.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: Math.ceil(windowMs / 1000) };
  }

  if (bucket.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  bucket.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  };
}

// ── Redis store (multi-instance production) ───────────────────────────────────

let _redis: Redis | null = null;

function getRedis(): Redis | null {
  if (_redis) return _redis;
  const url = process.env.RATE_LIMIT_REDIS_URL;
  const token = process.env.RATE_LIMIT_REDIS_TOKEN;
  if (!url || !token) return null;
  // The store is consulted on sign-in requests, so it must never be able to
  // hold one up. The client's defaults retry five times with back-off (about
  // four seconds before giving up) and set no time limit at all on a store
  // that accepts the connection and then says nothing. One attempt, bounded.
  _redis = new Redis({
    url,
    token,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  return _redis;
}

/** Longest a single store call may take before the memory limiter is used. */
const STORE_TIMEOUT_MS = 800;
/** After a store failure, how long to use the memory limiter without asking again. */
const STORE_RETRY_AFTER_MS = 30_000;
let storeUnavailableUntil = 0;

function noteStoreFailure(error: unknown): void {
  const wasAvailable = Date.now() >= storeUnavailableUntil;
  storeUnavailableUntil = Date.now() + STORE_RETRY_AFTER_MS;
  if (wasAvailable) {
    // Once per outage, and never with a key: keys contain addresses.
    console.warn(
      JSON.stringify({
        event: "rate_limit_store_unavailable",
        fallback: "memory",
        retryInSeconds: STORE_RETRY_AFTER_MS / 1000,
        error: error instanceof Error ? error.name : "unknown",
      })
    );
  }
}

/** Test seam: forget the cached client and any recorded outage. */
export function resetRateLimitStoreForTests(): void {
  _redis = null;
  storeUnavailableUntil = 0;
  memoryStore.clear();
}

// Atomic fixed-window counter via Lua: INCR + conditional PEXPIRE in one round-trip.
// The second PEXPIRE is a guard: a counter that somehow exists without an
// expiry would otherwise block its key for ever.
const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  pttl = tonumber(ARGV[2])
end
return {count, pttl}
`;

async function checkRedisLimit(
  redis: Redis,
  key: string,
  limit: number,
  windowMs: number
): Promise<RateLimitDecision> {
  const raw = await redis.eval(RATE_LIMIT_SCRIPT, [key], [limit, windowMs]);
  if (!Array.isArray(raw) || typeof raw[0] !== "number" || typeof raw[1] !== "number") {
    throw new Error("unexpected reply from the rate-limit store");
  }
  const result = raw as [number, number];
  const count = result[0];
  const pttlMs = result[1] > 0 ? result[1] : windowMs;

  if (count > limit) {
    return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil(pttlMs / 1000)) };
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: Math.ceil(pttlMs / 1000),
  };
}

// ── Shared helpers ────────────────────────────────────────────────────────────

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

function makeKey(scope: string, request: Request, explicitKey?: string): string {
  return `rl:${scope}:${explicitKey ?? getClientIp(request)}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function applyRateLimit(params: {
  scope: string;
  request: Request;
  limit: number;
  windowMs: number;
  /** Security Patch A follow-up -- overrides the default IP-derived key.
   * Use this for authenticated routes that must limit per-organization
   * (so one organization's usage can never exhaust another's allowance,
   * and multiple staff at the same organization share one budget
   * regardless of which IP each request comes from) rather than
   * per-client-IP (the only option previously available, which two
   * different organizations behind a shared IP -- e.g. the same office
   * network -- would have silently shared). */
  key?: string;
}): Promise<RateLimitDecision> {
  const key = makeKey(params.scope, params.request, params.key);

  if (process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER === "1") {
    return checkMemoryLimit(key, params.limit, params.windowMs);
  }

  const redis = getRedis();
  if (redis && Date.now() >= storeUnavailableUntil) {
    try {
      return await checkRedisLimit(redis, key, params.limit, params.windowMs);
    } catch (error) {
      // Store unavailable, slow, over quota or answering nonsense: use the
      // memory limiter rather than failing open or holding the request, and
      // leave the store alone for a short while.
      noteStoreFailure(error);
      return checkMemoryLimit(key, params.limit, params.windowMs);
    }
  }

  return checkMemoryLimit(key, params.limit, params.windowMs);
}

export async function requireRateLimit(params: {
  scope: string;
  request: Request;
  limit: number;
  windowMs: number;
  key?: string;
}): Promise<Response | null> {
  const result = await applyRateLimit(params);
  if (result.allowed) return null;

  return Response.json(
    {
      ok: false,
      error: "Rate limit exceeded. Please retry later.",
      retryAfterSeconds: result.retryAfterSeconds,
    },
    {
      status: 429,
      headers: { "Retry-After": String(result.retryAfterSeconds) },
    }
  );
}
