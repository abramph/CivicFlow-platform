import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const evalMock = vi.fn();
const constructed: Array<Record<string, unknown>> = [];

vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor(config: Record<string, unknown>) {
      constructed.push(config);
    }
    eval = evalMock;
  },
}));

import { applyRateLimit, MEMORY_STORE_MAX_KEYS, memoryRateLimitKeyCountForTests, resetRateLimitStoreForTests } from "../rate-limit";

const request = new Request("https://app.example.invalid/api/auth/x", {
  headers: { "cf-connecting-ip": "203.0.113.7" },
});
const check = (key = "k") => applyRateLimit({ scope: "test", request, limit: 3, windowMs: 60_000, key });

describe("rate-limit store resilience", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("RATE_LIMIT_REDIS_URL", "https://store.example.invalid");
    vi.stubEnv("RATE_LIMIT_REDIS_TOKEN", "fixture-token");
    vi.stubEnv("CIVICFLOW_USE_MEMORY_RATE_LIMITER", "");
    evalMock.mockReset();
    constructed.length = 0;
    resetRateLimitStoreForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("creates the client with no retries and a per-call time limit", async () => {
    evalMock.mockResolvedValue([1, 60_000]);
    await check();
    expect(constructed).toHaveLength(1);
    expect(constructed[0].retry).toEqual({ retries: 0 });
    const signal = (constructed[0].signal as () => AbortSignal)();
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("uses the store's count when the store answers", async () => {
    evalMock.mockResolvedValueOnce([3, 40_000]).mockResolvedValueOnce([4, 39_000]);
    expect(await check()).toMatchObject({ allowed: true, remaining: 0 });
    expect(await check()).toMatchObject({ allowed: false, retryAfterSeconds: 39 });
  });

  it("falls back to the memory limiter when the store fails — still limiting, never open", async () => {
    evalMock.mockRejectedValue(new Error("fetch failed"));
    const decisions = [];
    for (let i = 0; i < 5; i += 1) decisions.push(await check());
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false, false]);
  });

  it("leaves a failed store alone for 30 seconds, then tries it again", async () => {
    evalMock.mockRejectedValueOnce(new Error("timeout")).mockResolvedValue([1, 60_000]);
    await check("a");
    await check("b");
    await check("c");
    expect(evalMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_001);
    await check("d");
    expect(evalMock).toHaveBeenCalledTimes(2);
  });

  it("logs one line per outage and never a key or an address", async () => {
    evalMock.mockRejectedValue(new Error("ERR max requests limit exceeded"));
    await check("member@example.org");
    await check("member@example.org");
    expect(console.warn).toHaveBeenCalledTimes(1);
    const line = String(vi.mocked(console.warn).mock.calls[0][0]);
    expect(line).toContain("rate_limit_store_unavailable");
    expect(line).not.toContain("member@example.org");
    expect(line).not.toContain("203.0.113.7");
  });

  it("treats a malformed reply as a failure rather than as permission", async () => {
    evalMock.mockResolvedValue("Aborted");
    const decisions = [];
    for (let i = 0; i < 4; i += 1) decisions.push(await check());
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
  });

  it("keeps the memory limiter to a fixed size, dropping finished windows first", async () => {
    vi.stubEnv("CIVICFLOW_USE_MEMORY_RATE_LIMITER", "1");
    const at = (key: string, windowMs: number) => applyRateLimit({ scope: "size", request, limit: 3, windowMs, key });
    // A busy key whose window is still open, then the map filled with
    // counters whose windows have finished.
    for (let i = 0; i < 3; i += 1) await at("busy", 600_000);
    for (let i = 0; i < MEMORY_STORE_MAX_KEYS - 1; i += 1) await at(`short-${i}`, 1_000);
    expect(memoryRateLimitKeyCountForTests()).toBeLessThanOrEqual(MEMORY_STORE_MAX_KEYS);
    vi.advanceTimersByTime(2_000);
    await at("after", 1_000);
    // Finished windows went first; the open one is still counted.
    expect(memoryRateLimitKeyCountForTests()).toBe(2);
    expect(await at("busy", 600_000)).toMatchObject({ allowed: false });
    // Still bounded when nothing has finished: the oldest counters go.
    for (let i = 0; i < MEMORY_STORE_MAX_KEYS + 500; i += 1) await at(`long-${i}`, 600_000);
    expect(memoryRateLimitKeyCountForTests()).toBe(MEMORY_STORE_MAX_KEYS);
  });
});
