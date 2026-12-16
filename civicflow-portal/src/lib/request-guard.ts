import { Server, type IncomingMessage, type ServerResponse } from "node:http";

/** Our own addresses have ten values at most. */
export const MAX_QUERY_VALUES = 100;

/** Browsers keep at most 180 for one site, and ours has fewer than ten. */
export const MAX_COOKIES = 150;

function holdsMoreThan(text: string, separator: string, max: number): boolean {
  let found = 0;
  for (let at = text.indexOf(separator); at !== -1; at = text.indexOf(separator, at + 1)) {
    if (++found > max) return true;
  }
  return false;
}

export function hasTooManyValues(url: string, cookies = ""): boolean {
  return holdsMoreThan(url, "&", MAX_QUERY_VALUES) || holdsMoreThan(cookies, ";", MAX_COOKIES);
}

const INSTALLED = Symbol.for("unestra.requestGuard");

/**
 * Refuses an address or cookies with very many values before Next.js and
 * next-auth read them, because they need far longer for each further one. Installed once, at start.
 */
export function installRequestGuard(): void {
  const prototype = Server.prototype as Server & { [INSTALLED]?: boolean };
  if (prototype[INSTALLED]) return;
  prototype[INSTALLED] = true;
  const emit = prototype.emit;
  prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === "request" || event === "upgrade") {
      const [request, response] = args as [IncomingMessage, ServerResponse];
      if (hasTooManyValues(request.url ?? "", request.headers.cookie)) {
        if (event === "upgrade") request.destroy();
        else response.writeHead(400, { "Content-Type": "text/plain", Connection: "close" }).end("This request has too many values.");
        return true;
      }
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  } as typeof emit;
}
