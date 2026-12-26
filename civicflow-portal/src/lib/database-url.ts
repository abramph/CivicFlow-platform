/**
 * The address the app opens its database connections with.
 *
 * Without a limit Prisma opens up to twice the host's processors plus one, and
 * App Platform shows the whole host's: 17 where the database allows 25. During
 * a deployment two copies run side by side, so each must fit in half.
 * DATABASE_CONNECTION_LIMIT sets it per copy; unset, nothing changes.
 */
export function databaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const url = env.DATABASE_POOL_URL || env.DATABASE_URL;
  const limit = env.DATABASE_CONNECTION_LIMIT?.trim();
  if (!url || !limit) return url;
  // One connection is not enough: some work asks for a second one while it
  // holds the first.
  if (!/^\d{1,2}$/.test(limit) || Number(limit) < 2 || Number(limit) > 50) {
    console.error("DATABASE_CONNECTION_LIMIT is not a whole number from 2 to 50. It is ignored.");
    return url;
  }
  if (/[?&]connection_limit=/.test(url)) return url.replace(/([?&]connection_limit=)[^&]*/, `$1${limit}`);
  return `${url}${url.includes("?") ? "&" : "?"}connection_limit=${limit}`;
}
