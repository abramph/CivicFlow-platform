/**
 * The rows of an import stay in memory until the last one is stored, which can
 * take minutes. So one large import runs at a time. Small ones don't wait for
 * it, and previews don't count: they load only a few rows.
 */
const MAX_LARGE = 1;
const MAX_SMALL = 8;
const MAX_SMALL_EACH = 2;
const MAX_WAITING = 4;
export const importWaitForTests = { ms: 20_000, step: 250 };

interface State {
  large: Set<string>;
  small: string[];
  waiting: number;
}
// Shared, because the background timer is bundled with a copy of this module.
const shared = globalThis as typeof globalThis & { unestraImports?: State };
const state: State = (shared.unestraImports ??= { large: new Set(), small: [], waiting: 0 });

const ownIsRunning = (organizationId: string, small: boolean) =>
  small ? state.small.filter((id) => id === organizationId).length >= MAX_SMALL_EACH : state.large.has(organizationId);

/** A function that ends the import, or null when it can't start now. */
export function holdImport(organizationId: string, small = false): (() => void) | null {
  if (ownIsRunning(organizationId, small)) return null;
  if (small) {
    if (state.small.length >= MAX_SMALL) return null;
    state.small.push(organizationId);
    return () => {
      state.small.splice(state.small.indexOf(organizationId), 1);
    };
  }
  if (state.large.size >= MAX_LARGE) return null;
  state.large.add(organizationId);
  return () => {
    state.large.delete(organizationId);
  };
}

export async function withImportTurn(organizationId: string, work: () => Promise<Response>, small = false): Promise<Response> {
  const own = ownIsRunning(organizationId, small);
  let release = holdImport(organizationId, small);
  if (!release && !own && state.waiting < MAX_WAITING) {
    state.waiting++;
    try {
      const until = Date.now() + importWaitForTests.ms;
      while (!release && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, importWaitForTests.step));
        release = holdImport(organizationId, small);
      }
    } finally {
      state.waiting--;
    }
  }
  if (!release) {
    return Response.json(
      {
        ok: false,
        error: own
          ? "Your organization already has an import running. Please wait for it to finish before starting another."
          : "Another large import is running right now. Please try again in a few minutes.",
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
