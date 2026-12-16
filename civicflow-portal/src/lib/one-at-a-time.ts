import { PASSWORD_BUSY_MESSAGE } from "@/lib/password-busy";
import { ValidationError } from "@/lib/validation";

/**
 * Runs heavy work one piece at a time in this process, in order of arrival.
 * When `maxWaiting` pieces are already waiting, the next is refused with 429.
 * With `rest`, each piece is followed by a pause as long as the piece itself.
 */
export function oneAtATime(maxWaiting: number, busyMessage: string, { rest = false } = {}) {
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return function run<T>(work: () => Promise<T>): Promise<T> {
    if (waiting >= maxWaiting) return Promise.reject(new ValidationError(busyMessage, undefined, 429));
    waiting++;
    let started = 0;
    const turn = last
      .then(() => {
        started = Date.now();
        return work();
      })
      .finally(() => {
        waiting--;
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
