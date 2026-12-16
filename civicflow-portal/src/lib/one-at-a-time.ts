import { PASSWORD_BUSY_MESSAGE } from "@/lib/password-busy";
import { ValidationError } from "@/lib/validation";

const MAX_PER_CALLER = 2;

/**
 * Runs heavy work one piece at a time in this process, in order of arrival.
 * When `maxWaiting` pieces are already waiting, the next is refused with 429.
 * The same goes for one `caller` with two pieces already here. With `rest`,
 * each piece is followed by a pause as long as the piece itself.
 */
export function oneAtATime(maxWaiting: number, busyMessage: string, { rest = false } = {}) {
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const byCaller = new Map<string, number>();
  return function run<T>(work: () => Promise<T>, caller?: string): Promise<T> {
    const own = caller === undefined ? 0 : (byCaller.get(caller) ?? 0);
    if (waiting >= maxWaiting || own >= MAX_PER_CALLER) return Promise.reject(new ValidationError(busyMessage, undefined, 429));
    waiting++;
    if (caller !== undefined) byCaller.set(caller, own + 1);
    let started = 0;
    const turn = last
      .then(() => {
        started = Date.now();
        return work();
      })
      .finally(() => {
        waiting--;
        if (caller === undefined) return;
        const left = (byCaller.get(caller) ?? 1) - 1;
        if (left > 0) byCaller.set(caller, left);
        else byCaller.delete(caller);
      });
    last = turn
      .catch(() => {})
      .then(() => (rest && waiting > 0 ? new Promise((resolve) => setTimeout(resolve, Math.min(1_000, Date.now() - started))) : undefined));
    return turn;
  };
}

/**
 * Every password or backup code is checked or stored through here. Each takes
 * about a quarter of a second of computing. Without the pauses, many in a row
 * would leave no room for other requests.
 */
export const inPasswordTurn = oneAtATime(30, PASSWORD_BUSY_MESSAGE, { rest: true });
