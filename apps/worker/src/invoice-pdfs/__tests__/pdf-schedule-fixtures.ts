import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { vi } from "vitest";
import { createLogger } from "@eyadex/observability";

const realSetImmediate = globalThis.setImmediate;

export type PdfTestLogger = ReturnType<typeof createLogger>;

import { WORKER_LOG_EVENTS } from "../../shared/log-events.ts";
import type { PdfJobResult } from "../execute-pdf-job.ts";
import type { PdfTimers } from "../pdf-loop.ts";
import { PDF_CLINIC_PAGE_MAX, type PdfClinicFinder } from "../ports/pdf-clinic-finder.ts";
import type { LeasedPdfJob, PdfJobStore } from "../ports/pdf-job-store.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";

export interface ControllableClock {
  now: () => number;
  advance(ms: number): void;
  set(ms: number): void;
}

export function createClock(start = 0): ControllableClock {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    },
  };
}

export interface PendingTimer {
  readonly id: number;
  readonly delayMs: number;
  readonly runAt: number;
  cancelled: boolean;
  fired: boolean;
  readonly run: () => void;
}

export interface FakeTimersHarness {
  readonly timers: PdfTimers;
  readonly recorded: PendingTimer[];
  readonly delays: number[];
  cancelCount: number;
  pending(): PendingTimer[];
  fireNext(): boolean;
  flushDue(): number;
}

export function createFakeTimers(clock: ControllableClock): FakeTimersHarness {
  let nextId = 1;
  const recorded: PendingTimer[] = [];
  const active = new Set<PendingTimer>();
  const delays: number[] = [];

  const harness: FakeTimersHarness = {
    recorded,
    delays,
    cancelCount: 0,
    timers: {
      after(delayMs: number, run: () => void) {
        const entry: PendingTimer = {
          id: nextId++,
          delayMs,
          runAt: clock.now() + delayMs,
          cancelled: false,
          fired: false,
          run,
        };
        recorded.push(entry);
        active.add(entry);
        delays.push(delayMs);
        return () => {
          if (entry.cancelled || entry.fired) return;
          entry.cancelled = true;
          active.delete(entry);
          harness.cancelCount += 1;
        };
      },
    },
    pending() {
      return Array.from(active);
    },
    fireNext() {
      const next = harness.pending().sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!next) return false;
      next.fired = true;
      active.delete(next);
      if (next.runAt > clock.now()) clock.set(next.runAt);
      next.run();
      return true;
    },
    flushDue() {
      let count = 0;
      for (;;) {
        const next = harness
          .pending()
          .filter((entry) => entry.runAt <= clock.now())
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
        if (!next) break;
        next.fired = true;
        active.delete(next);
        count += 1;
        next.run();
      }
      return count;
    },
  };

  return harness;
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface LogCapture {
  readonly logger: PdfTestLogger;
  lines(): Record<string, unknown>[];
  raw(): string;
  clear(): void;
}

export function createLogCapture(): LogCapture {
  let buffer = "";
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString();
      callback();
    },
  });
  const logger = createLogger("info", { destination, events: WORKER_LOG_EVENTS });
  return {
    logger,
    raw: () => buffer,
    lines: () =>
      buffer
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    clear() {
      buffer = "";
    },
  };
}

export function makeClinicIds(count: number): string[] {
  return Array.from({ length: count }, () => randomUUID()).sort();
}

export function createScopedClinicFinder(
  rawFinder: PdfClinicFinder,
  allowedIds: ReadonlySet<string>,
): PdfClinicFinder {
  return {
    async page(after: string | null, limit: number): Promise<readonly string[]> {
      const collected: string[] = [];
      let cursor = after;
      while (collected.length < limit) {
        const batch = await rawFinder.page(cursor, PDF_CLINIC_PAGE_MAX);
        for (const id of batch) {
          if (allowedIds.has(id)) {
            collected.push(id);
            if (collected.length >= limit) break;
          }
        }
        if (batch.length < PDF_CLINIC_PAGE_MAX) break;
        cursor = batch[batch.length - 1] ?? null;
      }
      return collected;
    },
  };
}

export function createFakeFinder(
  clinicsOrPage:
    readonly string[] | ((after: string | null, limit: number) => Promise<readonly string[]>),
): PdfClinicFinder & { page: ReturnType<typeof vi.fn<PdfClinicFinder["page"]>> } {
  const impl =
    typeof clinicsOrPage === "function"
      ? clinicsOrPage
      : async (after: string | null, limit: number) => {
          const sorted = [...clinicsOrPage].sort();
          const start = after === null ? 0 : sorted.findIndex((id) => id > after);
          if (start === -1) return [];
          return sorted.slice(start, start + limit);
        };
  return {
    page: vi.fn(impl),
  };
}

export function createFakeRenderer(initialRetired = false): PdfModelRenderer & {
  retired: boolean;
  render: ReturnType<typeof vi.fn<PdfModelRenderer["render"]>>;
} {
  return {
    retired: initialRetired,
    render: vi.fn(async () => new Uint8Array()),
  };
}

export function createFakeJobStore(claimImpl?: PdfJobStore["claimNext"]): Pick<
  PdfJobStore,
  "claimNext"
> & {
  claimNext: ReturnType<typeof vi.fn<PdfJobStore["claimNext"]>>;
} {
  return {
    claimNext: vi.fn(claimImpl ?? (async () => ({ kind: "empty" as const }))),
  };
}

export function makeLeasedJob(
  clinicId: string,
  overrides: Partial<LeasedPdfJob> = {},
): LeasedPdfJob {
  const now = new Date();
  return {
    clinicId,
    jobId: randomUUID(),
    invoiceId: randomUUID(),
    invoiceVersion: 1,
    renderRevision: "typst-v1:1:1:1",
    attempt: 1,
    fence: 1n,
    leaseToken: randomUUID(),
    leaseUntil: new Date(now.getTime() + 60_000),
    deadlineAt: new Date(now.getTime() + 60_000),
    deadlineRemainingMs: 60_000,
    ...overrides,
  };
}

export function makeJobResult(overrides: Partial<PdfJobResult> = {}): PdfJobResult {
  return {
    outcome: "published",
    spoolLeftBehind: false,
    uploadLeftUnresolved: false,
    ...overrides,
  } as PdfJobResult;
}

export async function flushMicrotasks(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}
