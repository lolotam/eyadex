import { Writable } from "node:stream";
import { vi } from "vitest";
import { createLogger, type Logger } from "@eyadex/observability";

import { WORKER_LOG_EVENTS } from "../shared/log-events.ts";
import type { PdfClaim } from "../invoice-pdfs/ports/pdf-job-store.ts";
import {
  fakeBlobs,
  fakeDatabase,
  fakeLogos,
  fakeOutbox,
  fakeRenderer,
  SYNTHETIC_KEY_V1,
} from "../invoice-pdfs/__tests__/pdf-runtime-fixtures.ts";
import { createDeferred, type Deferred } from "../invoice-pdfs/__tests__/pdf-schedule-fixtures.ts";

export { createDeferred, type Deferred };

export const SYNTHETIC_SEAL_KEY_A = Buffer.alloc(32, 0x31).toString("base64");
export const SYNTHETIC_SEAL_KEY_B = Buffer.alloc(32, 0x32).toString("base64");

export function validWorkerEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    WORKER_HOST: "127.0.0.1",
    WORKER_PORT: "3002",
    LOG_LEVEL: "info",
    DATABASE_URL: "postgres://eyadex_app:synthetic-app@127.0.0.1:5432/eyadex",
    DISPATCHER_DATABASE_URL: "postgres://eyadex_dispatcher:synthetic-disp@127.0.0.1:5432/eyadex",
    PLATFORM_DATABASE_URL: "postgres://eyadex_platform:synthetic-plat@127.0.0.1:5432/eyadex",
    OUTBOX_SEAL_KEY: SYNTHETIC_SEAL_KEY_A,
    MAIL_PROVIDER_SEAL_KEY: SYNTHETIC_SEAL_KEY_B,
    APP_URL: "https://app.example.test",
    PLATFORM_URL: "https://platform.example.test",
    RESEND_API_KEY: "re_synthetic_test_key",
    MAIL_FROM: "Eyadex <no-reply@example.test>",
    MEDICAL_KEY_VERSION: "1",
    MEDICAL_MASTER_KEY_V1: SYNTHETIC_KEY_V1,
    ...overrides,
  };
}

export interface CapturedLogs {
  readonly logger: Logger;
  lines(): Record<string, unknown>[];
  raw(): string;
  shutdownLines(): Record<string, unknown>[];
  clear(): void;
}

export function createWorkerLogCapture(): CapturedLogs {
  let buffer = "";
  const destination = new Writable({
    write(chunk, _encoding, done) {
      buffer += chunk.toString();
      done();
    },
  });
  const logger = createLogger("info", { destination, events: WORKER_LOG_EVENTS });
  const lines = () =>
    buffer
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const { time: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
        return rest;
      });
  return {
    logger,
    raw: () => buffer,
    lines,
    shutdownLines: () =>
      lines().filter((line) => String(line["msg"]).startsWith("worker shutdown")),
    clear: () => void (buffer = ""),
  };
}

export function createThrowingLogger(): Logger {
  const boom = () => {
    throw new Error("logger-synthetic-boom");
  };
  const logger: Record<string, unknown> = {
    level: "info",
    fatal: boom,
    error: boom,
    warn: boom,
    info: boom,
    debug: boom,
    trace: boom,
    silent: () => undefined,
    child: () => logger,
  };
  return logger as unknown as Logger;
}

export interface FakeShutdownTimerEntry {
  readonly id: number;
  readonly delayMs: number;
  readonly runAt: number;
  cancelled: boolean;
  fired: boolean;
  unrefd: boolean;
  readonly run: () => void;
}

export function createFakeShutdownTimers(start = 1_000) {
  let current = start;
  let nextId = 1;
  const entries: FakeShutdownTimerEntry[] = [];
  const active = new Map<object, FakeShutdownTimerEntry>();
  const timers = {
    setTimeout(callback: () => void, ms: number) {
      const entry: FakeShutdownTimerEntry = {
        id: nextId++,
        delayMs: ms,
        runAt: current + ms,
        cancelled: false,
        fired: false,
        unrefd: false,
        run: callback,
      };
      const handle = { unref: () => ((entry.unrefd = true), handle) };
      entries.push(entry);
      active.set(handle, entry);
      return handle;
    },
    clearTimeout(handle: unknown) {
      if (handle === null || typeof handle !== "object") return;
      const entry = active.get(handle);
      if (entry) {
        entry.cancelled = true;
        active.delete(handle);
      }
    },
    now: () => current,
  };
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    timers,
    entries,
    now: () => current,
    async advanceBy(ms: number) {
      const target = current + ms;
      for (;;) {
        let earliest: [object, FakeShutdownTimerEntry] | undefined;
        for (const pair of active.entries()) {
          if (
            pair[1].runAt <= target &&
            (!earliest || pair[1].runAt < earliest[1].runAt || pair[1].id < earliest[1].id)
          ) {
            earliest = pair;
          }
        }
        if (!earliest) break;
        current = earliest[1].runAt;
        earliest[1].fired = true;
        active.delete(earliest[0]);
        earliest[1].run();
        await flush();
      }
      current = target;
      await flush();
    },
    activeCount: () => active.size,
    anyUnrefd: () => entries.some((entry) => entry.unrefd),
  };
}

export function createFakeResources() {
  return {
    db: fakeDatabase(),
    renderer: fakeRenderer(),
    blobs: fakeBlobs(),
    logos: fakeLogos(),
    outbox: fakeOutbox(),
    finder: {
      page: vi.fn<(after: string | null, limit: number) => Promise<readonly string[]>>(
        async () => [],
      ),
    },
    store: {
      claimNext: vi.fn<(clinicId: string) => Promise<PdfClaim>>(async () => ({ kind: "empty" })),
    },
    ledger: {},
    eligibility: {},
    inputs: {},
    expiry: {},
    cleanup: {},
    scans: {},
    probes: {
      overview: vi.fn(async () => ({ unproven: 0, oldestUnprovenAt: null })),
      probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
    },
    execute: vi.fn(async () => ({
      outcome: "published" as const,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    })),
    sweep: {
      sweep: vi.fn(),
      sweepPage: vi.fn(async () => ({
        listed: 0,
        more: false,
        report: {
          expired: 0,
          anomalies: 0,
          jobsVisited: 0,
          deleted: 0,
          stillPresent: 0,
          storeFailed: 0,
          rechecked: 0,
          markersCleared: 0,
          markersMoved: 0,
        },
      })),
    },
    scan: {
      scan: vi.fn(),
      scanPage: vi.fn(async () => ({
        listed: 0,
        more: false,
        report: {
          found: 0,
          jobsVisited: 0,
          anomalies: 0,
          deleted: 0,
          stillPresent: 0,
          storeFailed: 0,
          rechecked: 0,
          markersCleared: 0,
          markersMoved: 0,
          markersRestored: 0,
        },
      })),
    },
    ping: vi.fn<() => Promise<void>>(async () => undefined),
    close: vi.fn<() => Promise<void>>(async () => undefined),
  };
}
