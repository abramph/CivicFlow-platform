import http from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { holdImport, importWaitForTests, withImportTurn } from "@/lib/imports/import-turn";
import { processPhotoUpload } from "@/lib/labs/pta/photo-pipeline";
import { oneAtATime } from "@/lib/one-at-a-time";
import { hasTooManyQueryValues, installRequestGuard } from "@/lib/request-guard";

describe("heavy work", () => {
  it("runs one piece at a time, in order, also after a failure", async () => {
    const run = oneAtATime(3, "busy");
    const seen: string[] = [];
    const piece = (name: string, fail = false) => async () => {
      seen.push(`${name} starts`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(`${name} ends`);
      if (fail) throw new Error(name);
      return name;
    };
    const all = await Promise.allSettled([run(piece("a", true)), run(piece("b")), run(piece("c")), run(piece("d"))]);
    expect(seen).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
    expect(all.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled", "rejected"]);
    expect((all[3] as PromiseRejectedResult).reason).toMatchObject({ message: "busy", status: 429 });
    expect(await run(piece("e"))).toBe("e");
  });

  it("can leave room for others between two pieces", async () => {
    const run = oneAtATime(9, "busy", { rest: true });
    const times: number[] = [];
    const piece = async () => {
      times.push(performance.now());
      await new Promise((resolve) => setTimeout(resolve, 60));
      times.push(performance.now());
    };
    await Promise.all([run(piece), run(piece)]);
    expect(times[2] - times[1]).toBeGreaterThan(40);
  });

  it("runs one import at a time; another organization waits a little", async () => {
    Object.assign(importWaitForTests, { ms: 60, step: 5 });
    const ok = async () => Response.json({ ok: true });
    const first = holdImport("a")!;
    const refused = await withImportTurn("a", ok);
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatch(/^Your organization already/);
    expect((await withImportTurn("b", ok)).status).toBe(429);
    const waits = withImportTurn("b", ok);
    setTimeout(first, 10);
    expect((await waits).status).toBe(200);
    await expect(withImportTurn("c", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect((await withImportTurn("c", ok)).status).toBe(200);
  });

  it("refuses a small photo that becomes very large, and keeps ordinary ones", async () => {
    const image = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: "#fff8" } });
    const dense = await image(5000, 5000).toColourspace("rgb16").png().toBuffer();
    expect((await sharp(dense).metadata()).depth).toBe("ushort");
    await expect(processPhotoUpload(dense, "image/png")).rejects.toThrow("too large");
    expect(await processPhotoUpload(await image(4000, 3000).png().toBuffer(), "image/png")).toMatchObject({ width: 1600, height: 1200 });
  }, 20_000);
});

describe("addresses with very many values", () => {
  it("are told apart from ordinary ones", () => {
    expect(hasTooManyQueryValues("/members?" + "a=1&".repeat(100))).toBe(false);
    expect(hasTooManyQueryValues("/members?" + "a&".repeat(101))).toBe(true);
    expect(hasTooManyQueryValues("/")).toBe(false);
  });

  it("are refused before the application sees them", async () => {
    installRequestGuard();
    installRequestGuard();
    let seen = 0;
    const server = http.createServer((_, response) => {
      seen++;
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    expect((await fetch(`${base}?${"a&".repeat(7000)}`)).status).toBe(400);
    expect(seen).toBe(0);
    expect(await (await fetch(`${base}?a=1&b=2`)).text()).toBe("ok");
    expect(seen).toBe(1);
    server.close();
  });
});
