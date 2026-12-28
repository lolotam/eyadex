/**
 * The bounds of one wait for the file (ADR-0044, the P5 web handoff; review lesson 3.4: polling
 * always has an end). Pure: the caller owns the timer, this only answers when and whether.
 */
const FAST_UNTIL_MS = 30_000;
const FAST_EVERY_MS = 2_000;
const SLOW_EVERY_MS = 5_000;
export const WAIT_LIMIT_MS = 360_000;

/**
 * How long to wait before the next status read: 2 s after each answer for the first 30 s of the
 * wait, then 5 s. Counted from the answer, so one read never overlaps the next.
 */
export function nextPollDelayMs(waitedMs: number): number {
  return waitedMs < FAST_UNTIL_MS ? FAST_EVERY_MS : SLOW_EVERY_MS;
}

/**
 * Whether another read fits in the wait. `waitedMs` is time since the server first answered
 * `pending`, pauses included, so the wait always ends even after a long pause.
 */
export function withinWaitLimit(waitedMs: number): boolean {
  return waitedMs < WAIT_LIMIT_MS;
}
