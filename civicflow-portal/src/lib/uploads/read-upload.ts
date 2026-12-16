/**
 * Reads a multipart upload with limits that hold whatever the request says
 * about itself. The body is kept in memory while it is parsed, so the size of
 * one upload and of all uploads together has to be bounded.
 *
 * The totals belong to this process, like those in parse-admission.ts.
 */
const MEGABYTE = 1024 * 1024;
/** Room for the parts of a form around the file itself. */
const FORM_OVERHEAD = 256 * 1024;

const limits = { totalBytes: 80 * MEGABYTE, perCallerBytes: 52 * MEGABYTE, timeMs: 120_000 };

let reserved = 0;
const reservedBy = new Map<string, number>();

function refuse(status: number, error: string, retryAfterSeconds?: number): Response {
  return Response.json(
    { ok: false, error, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
    { status, headers: retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined }
  );
}

class TooLarge extends Error {}
class TooSlow extends Error {}

function bounded(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let seen = 0;
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TooSlow()), limits.timeMs);
  });
  late.catch(() => {});
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await Promise.race([reader.read(), late]);
        if (done) {
          clearTimeout(timer);
          return controller.close();
        }
        seen += value.byteLength;
        if (seen > max) throw new TooLarge();
        controller.enqueue(value);
      } catch (error) {
        clearTimeout(timer);
        void reader.cancel().catch(() => {});
        controller.error(error);
      }
    },
    cancel(reason) {
      clearTimeout(timer);
      return reader.cancel(reason);
    },
  });
}

/**
 * Runs `handle` with the form of `request`. `caller` is the organization, or the
 * address when nobody has signed in yet. The memory counts as used until `handle`
 * has finished.
 */
export async function withUpload(
  request: Request,
  { maxFileBytes, caller }: { maxFileBytes: number; caller: string },
  handle: (form: FormData) => Promise<Response>
): Promise<Response> {
  const tooLarge = () => refuse(413, `File too large (max ${Math.floor(maxFileBytes / MEGABYTE)} MB)`);
  const max = maxFileBytes + FORM_OVERHEAD;

  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    return refuse(415, "Unsupported content type. Expected a multipart/form-data file upload.");
  }
  const header = request.headers.get("content-length");
  const declared = header && /^\d+$/.test(header) ? Number(header) : null;
  if (declared !== null && declared > max) return tooLarge();
  if (!request.body) return refuse(400, "Could not read the uploaded file. Please try again.");

  const size = declared ?? max;
  const mine = reservedBy.get(caller) ?? 0;
  if (reserved + size > limits.totalBytes || mine + size > limits.perCallerBytes) {
    return refuse(429, "Other files are being uploaded right now. Please try again shortly.", 10);
  }
  reserved += size;
  reservedBy.set(caller, mine + size);
  try {
    let form: FormData;
    try {
      form = await new Response(bounded(request.body, size), { headers: { "content-type": type } }).formData();
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof TooLarge) return tooLarge();
      if (cause instanceof TooSlow) return refuse(408, "The upload took too long. Please try again.");
      return refuse(400, "Could not read the uploaded file. Please try again.");
    }
    for (const value of form.values()) {
      if (value instanceof File && value.size > maxFileBytes) return tooLarge();
    }
    return await handle(form);
  } finally {
    reserved -= size;
    const left = (reservedBy.get(caller) ?? 0) - size;
    if (left > 0) reservedBy.set(caller, left);
    else reservedBy.delete(caller);
  }
}

export const uploadLimitsForTests = limits;
export const reservedBytesForTests = () => reserved;
