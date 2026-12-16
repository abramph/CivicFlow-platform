import NextAuth from "next-auth";
import { NextRequest } from "next/server";
import { authOptions } from "@/lib/authOptions";
import { BodyError, readText } from "@/lib/uploads/bounded-body";

const handler = NextAuth(authOptions);

/** next-auth reads the body itself, without a limit. */
async function POST(request: NextRequest, context: unknown): Promise<Response> {
  let body: string;
  try {
    body = await readText(request, 64 * 1024);
  } catch (error) {
    return Response.json({ error: "Could not read the request." }, { status: error instanceof BodyError ? error.status : 400 });
  }
  const { url, headers } = request;
  return handler(new NextRequest(url, { method: "POST", headers, body }), context);
}

export { handler as GET, POST };
