/**
 * The rows of an import stay in memory until the last one is stored, which can
 * take minutes. So one import runs at a time in this process. Most take a second
 * or two, so others wait a little before they are asked to try again.
 * Previews don't count: they load only a few rows.
 */
const MAX_IMPORTS = 1;
const MAX_WAITING = 4;
export const importWaitForTests = { ms: 20_000, step: 250 };
const running = new Set<string>();
let waiting = 0;

/** A function that ends the import, or null when it can't start now. */
export function holdImport(organizationId: string): (() => void) | null {
  if (running.size >= MAX_IMPORTS || running.has(organizationId)) return null;
  running.add(organizationId);
  return () => {
    running.delete(organizationId);
  };
}

export async function withImportTurn(organizationId: string, work: () => Promise<Response>): Promise<Response> {
  const own = running.has(organizationId);
  let release = holdImport(organizationId);
  if (!release && !own && waiting < MAX_WAITING) {
    waiting++;
    const until = Date.now() + importWaitForTests.ms;
    while (!release && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, importWaitForTests.step));
      release = holdImport(organizationId);
    }
    waiting--;
  }
  if (!release) {
    return Response.json(
      {
        ok: false,
        error: own
          ? "Your organization already has an import running. Please wait for it to finish before starting another."
          : "Other imports are running right now. Please try again in a few minutes.",
        retryAfterSeconds: 60,
      },
      { status: 429, headers: { "Retry-After": "60" } }
    );
  }
  try {
    return await work();
  } finally {
    release();
  }
}
