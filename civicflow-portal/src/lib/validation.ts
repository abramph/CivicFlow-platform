import { z } from "zod";
import { BodyError, readJson } from "@/lib/uploads/bounded-body";

export class ValidationError extends Error {
  constructor(message: string, readonly details?: unknown, readonly status: number = 400) {
    super(message);
    this.name = "ValidationError";
  }
}

export async function parseJsonBody<T>(
  request: Request,
  schema: z.ZodSchema<T>,
  maxBytes?: number
): Promise<T> {
  let payload: unknown;
  try {
    payload = await readJson(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyError) throw new ValidationError(error.message);
    throw new ValidationError("Invalid JSON body");
  }

  const result = schema.safeParse(payload);
  if (!result.success) {
    // A long list can have an error for each value in it.
    const first = new z.ZodError(result.error.issues.slice(0, 50));
    throw new ValidationError("Validation failed", first.flatten());
  }

  return result.data;
}

export function jsonError(message: string, status = 400, details?: unknown, referenceId?: string): Response {
  return Response.json(
    {
      ok: false,
      error: message,
      ...(details ? { details } : {}),
      ...(referenceId ? { referenceId } : {}),
    },
    { status }
  );
}

export { z };
