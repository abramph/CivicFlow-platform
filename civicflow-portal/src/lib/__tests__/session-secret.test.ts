import { readFileSync } from "node:fs";
import { decode, encode } from "next-auth/jwt";
import { describe, expect, it } from "vitest";
import { sessionSecret } from "@/lib/session-secret";

const before = "a-secret-from-the-settings";
const after = "another-secret";
const cookie = (secret: string) => encode({ token: { userId: "u1" }, secret });
const reads = async (token: string, secret: string) => Boolean(await decode({ token, secret }).catch(() => null));

describe("browser sessions and going back to an earlier version", () => {
  it("an earlier version, which signs with the secret itself, can't read a session made here", async () => {
    const made = await cookie(sessionSecret({ NEXTAUTH_SECRET: before })!);
    expect(await reads(made, sessionSecret({ NEXTAUTH_SECRET: before })!)).toBe(true);
    expect(await reads(made, before)).toBe(false);
  });

  it("nor is a session made there accepted here", async () => {
    expect(await reads(await cookie(before), sessionSecret({ NEXTAUTH_SECRET: before })!)).toBe(false);
  });

  it("renewing the setting ends the sessions of both versions", async () => {
    expect(await reads(await cookie(before), after)).toBe(false);
    expect(await reads(await cookie(sessionSecret({ NEXTAUTH_SECRET: before })!), sessionSecret({ NEXTAUTH_SECRET: after })!)).toBe(false);
  });

  it("is missing when the setting is missing, not a key anybody could guess", () => {
    expect(sessionSecret({})).toBeUndefined();
    expect(sessionSecret({ NEXTAUTH_SECRET: "" })).toBeUndefined();
  });

  it("is the key both places use", () => {
    expect(readFileSync(`${process.cwd()}/src/proxy.ts`, "utf8")).toContain("getToken({ req, secret: sessionSecret() })");
    expect(readFileSync(`${process.cwd()}/src/lib/authOptions.ts`, "utf8")).toContain("secret: sessionSecret(),");
  });
});
