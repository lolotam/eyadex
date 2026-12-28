/**
 * One timer and one cancellation, owned together, for as long as the page shows one invoice to one
 * caller. `halt` stops what is running now (a rest, a stop); `end` retires the whole wait (a new
 * scope, an unmount). Not a React hook: the page keeps one in a ref and ends it on every exit.
 */
export type Wait = {
  /** A new call, replacing the one in flight (which is aborted). */
  call(): AbortSignal;
  /** The call ended by itself (an answer or a refusal): nothing is left to abort for it. */
  answered(): void;
  /** One timer at most: setting a timer clears the previous one. */
  after(ms: number, work: () => void): void;
  /** Stops the timer and the call in flight; the wait itself stays usable for the next call. */
  halt(): void;
  /** Retires the wait: clears the timer, aborts the call, and no later timer does any work. */
  end(): void;
  /** True once `end` was called: nothing started under this wait may change the page. */
  readonly done: boolean;
};

export function startWait(): Wait {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let call: AbortController | null = null;
  let ended = false;
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    get done() {
      return ended;
    },
    call() {
      call?.abort();
      call = new AbortController();
      return call.signal;
    },
    answered() {
      call = null;
    },
    after(ms, work) {
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!ended) work();
      }, ms);
    },
    halt() {
      clearTimer();
      call?.abort();
      call = null;
    },
    end() {
      if (ended) return;
      ended = true;
      this.halt();
    },
  };
}
