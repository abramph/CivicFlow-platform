let busy = false;

/**
 * Runs one desktop migration at a time in this process. Its data stays in
 * memory until the last row is stored, which can take minutes.
 */
export async function withMigrationTurn(work: () => Promise<Response>): Promise<Response> {
  if (busy) {
    return Response.json(
      { ok: false, error: "Another import is running right now. Please try again in a few minutes.", retryAfterSeconds: 60 },
      { status: 429, headers: { "Retry-After": "60" } }
    );
  }
  busy = true;
  try {
    return await work();
  } finally {
    busy = false;
  }
}
