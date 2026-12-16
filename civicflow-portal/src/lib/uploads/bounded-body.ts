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

/** Each piece that arrives costs time and memory of its own, however small. */
const maxPieces = (max: number) => 2000 + max / 512;
const BLOCK = 64 * 1024;

/**
 * Passes `body` on in blocks, and stops at `max` bytes, after very many tiny
 * pieces, or when the sender goes quiet.
 */
export function boundedStream(
  body: ReadableStream<Uint8Array>,
  max: number,
  inspect?: (chunk: Uint8Array) => void
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const deadline = Date.now() + bodyTimesForTests.totalMs;
  let seen = 0;
  let pieces = 0;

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
          // Copied together, so that no piece is kept on its own.
          let block = Buffer.alloc(0);
          let used = 0;
          while (used < BLOCK) {
            const { done, value } = await next();
            if (done) {
              if (used) controller.enqueue(new Uint8Array(block.subarray(0, used)));
              return controller.close();
            }
            seen += value.byteLength;
            if (seen > max) throw new BodyError(413, "The request is too large.");
            if (++pieces > maxPieces(max)) throw new BodyError(400, "The request came in too many pieces.");
            inspect?.(value);
            if (used + value.byteLength > block.length) {
              const larger = Buffer.alloc(Math.max(2 * block.length, used + value.byteLength, 4096));
              block.copy(larger, 0, 0, used);
              block = larger;
            }
            block.set(value, used);
            used += value.byteLength;
          }
          controller.enqueue(new Uint8Array(block.subarray(0, used)));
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

/** A long member list has about five of these for each member. */
const MAX_JSON_VALUES = 50_000;

/** Whether `text` has very many values. Commas and brackets inside texts don't count. */
function hasTooManyValues(text: string): boolean {
  let values = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) quoted = !quoted;
    else if (quoted) {
      if (code === 0x5c) i++;
    } else if ((code === 0x2c || code === 0x5b || code === 0x7b) && ++values > MAX_JSON_VALUES) return true;
  }
  return false;
}

/** Like `request.json()`. */
export async function readJson(request: Request, max?: number): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = await readText(request, max);
  if (hasTooManyValues(text)) throw new BodyError(413, "The request has too many values.");
  return JSON.parse(text);
}
