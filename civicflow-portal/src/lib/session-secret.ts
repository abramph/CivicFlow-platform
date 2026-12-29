import { createHmac } from "node:crypto";

/**
 * What browser sessions are signed with: a key made from NEXTAUTH_SECRET, not
 * the secret itself.
 *
 * Releases before 2.1 signed with the secret itself and don't notice that a
 * password was changed. If the app has to go back to one of them, it must not
 * accept a session that 2.1 has ended; with a different key it can't read any
 * session made here, and everybody signs in once more. src/proxy.ts and
 * src/lib/authOptions.ts must use the same key.
 */
export function sessionSecret(env: Record<string, string | undefined> = process.env): string | undefined {
  const secret = env.NEXTAUTH_SECRET;
  return secret ? createHmac("sha256", secret).update("unestra-browser-session-2").digest("base64url") : undefined;
}
