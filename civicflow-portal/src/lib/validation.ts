import { z } from "zod";
import { BodyError, readJson } from "@/lib/uploads/bounded-body";

export class ValidationError extends Error {
  readonly status = 400;
  constructor(message: string, readonly details?: unknown) {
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
    throw new ValidationError("Validation failed", result.error.flatten());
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
