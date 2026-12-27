/**
 * The address the app opens its database connections with, and how many it may
 * open.
 *
 * Without a limit Prisma opens up to twice the host's processors plus one, and
 * App Platform shows the whole host's: 17. The database allows 22 (25 less 3
 * it keeps for itself), its own monitoring uses one, and during a deployment
 * two copies of the app run side by side. So a copy may have at most 10, and
 * gets 8 when DATABASE_CONNECTION_LIMIT is missing or wrong: a mistake in the
 * settings must neither keep the site from starting nor bring back the 17.
 * Outside production nothing changes unless the limit is set.
 */
const LOWEST = 2; // Some work asks for a second connection while it holds the first.
const HIGHEST = 10;
const SAFE = 8;

type Env = Record<string, string | undefined>;
export type ConnectionLimit = {
  /** Null: not limited here (only outside production). */
  limit: number | null;
  source: "setting" | "safe_default" | "none";
  problem?: "missing" | "not_a_whole_number" | "too_low" | "too_high";
};

export function connectionLimit(env: Env = process.env): ConnectionLimit {
  const value = env.DATABASE_CONNECTION_LIMIT?.trim();
  if (!value) return env.NODE_ENV === "production" ? { limit: SAFE, source: "safe_default", problem: "missing" } : { limit: null, source: "none" };
  const problem = !/^\d+$/.test(value) ? "not_a_whole_number" : Number(value) < LOWEST ? "too_low" : Number(value) > HIGHEST ? "too_high" : undefined;
  return problem ? { limit: SAFE, source: "safe_default", problem } : { limit: Number(value), source: "setting" };
}

export function databaseUrl(env: Env = process.env): string | undefined {
  const url = env.DATABASE_POOL_URL || env.DATABASE_URL;
  const { limit } = connectionLimit(env);
  if (!url || limit === null) return url;
  if (/[?&]connection_limit=/.test(url)) return url.replace(/([?&]connection_limit=)[^&]*/, `$1${limit}`);
  return `${url}${url.includes("?") ? "&" : "?"}connection_limit=${limit}`;
}

/** One line per start with the limit in use. Never the address, nor the value somebody typed. */
export function reportConnectionLimit(env: Env = process.env): void {
  const { limit, source, problem } = connectionLimit(env);
  if (problem) {
    console.error(JSON.stringify({ event: "database_connection_limit_problem", setting: "DATABASE_CONNECTION_LIMIT", problem, allowed: `${LOWEST} to ${HIGHEST}`, using: limit }));
  }
  console.log(JSON.stringify({ event: "database_connection_limit", limit, source }));
}
