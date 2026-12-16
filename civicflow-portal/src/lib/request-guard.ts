import { Server, type IncomingMessage, type ServerResponse } from "node:http";

/** Our own addresses have ten values at most. */
export const MAX_QUERY_VALUES = 100;

export function hasTooManyQueryValues(url: string): boolean {
  let values = 0;
  for (let at = url.indexOf("&"); at !== -1; at = url.indexOf("&", at + 1)) {
    if (++values > MAX_QUERY_VALUES) return true;
  }
  return false;
}

const INSTALLED = Symbol.for("unestra.requestGuard");

/**
 * Refuses an address with very many values before Next.js reads it, because
 * Next.js needs far longer for each further one. Installed once, at start.
 */
export function installRequestGuard(): void {
  const prototype = Server.prototype as Server & { [INSTALLED]?: boolean };
  if (prototype[INSTALLED]) return;
  prototype[INSTALLED] = true;
  const emit = prototype.emit;
  prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === "request" || event === "upgrade") {
      const [request, response] = args as [IncomingMessage, ServerResponse];
      if (hasTooManyQueryValues(request.url ?? "")) {
        if (event === "upgrade") request.destroy();
        else response.writeHead(400, { "Content-Type": "text/plain", Connection: "close" }).end("This address is too long.");
        return true;
      }
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  } as typeof emit;
}
