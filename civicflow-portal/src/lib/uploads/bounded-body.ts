/**
 * Reading a request body with limits that hold whatever the request says
 * about itself. Without them one request, even from somebody who isn't signed
 * in, can use more memory than the server has.
 */
export class BodyError extends Error {
  constructor(readonly status: 400 | 408 | 413 | 429, message: string) {
    super(message);
    this.name = "BodyError";
  }
}

/** Ordinary requests are a few kilobytes. */
export const MAX_JSON_REQUEST_BYTES = 1024 * 1024;

export const bodyTimesForTests = { idleMs: 15_000, totalMs: 300_000 };

/** The length a request gives for its body, or null when it gives none. */
export function declaredLength(request: Request): number | null {
  const header = request.headers.get("content-length");
  return header && /^\d+$/.test(header) ? Number(header) : null;
}

/** Passes `body` on, and stops at `max` bytes or when the sender goes quiet. */
export function boundedStream(
  body: ReadableStream<Uint8Array>,
  max: number,
  inspect?: (chunk: Uint8Array) => void
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const deadline = Date.now() + bodyTimesForTests.totalMs;
  let seen = 0;

  function next(): Promise<ReadableStreamReadResult<Uint8Array>> {
    const wait = Math.max(0, Math.min(bodyTimesForTests.idleMs, deadline - Date.now()));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BodyError(408, "The upload took too long. Please try again.")), wait);
      reader.read().then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await next();
          if (done) return controller.close();
          seen += value.byteLength;
          if (seen > max) throw new BodyError(413, "The request is too large.");
          inspect?.(value);
          controller.enqueue(value);
        } catch (error) {
          void reader.cancel().catch(() => {});
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 }
  );
}

export async function readText(request: Request, max = MAX_JSON_REQUEST_BYTES): Promise<string> {
  if ((declaredLength(request) ?? 0) > max) throw new BodyError(413, "The request is too large.");
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  const reader = boundedStream(request.body, max).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(chunks));
    chunks.push(value);
  }
}

/** Like `request.json()`. */
export async function readJson(request: Request, max?: number): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return JSON.parse(await readText(request, max));
}
