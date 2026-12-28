import { describe, expect, it, vi } from "vitest";

import { createPdfJobPoller } from "../poll-pdf-jobs.ts";
import {
  createClock,
  createDeferred,
  createFakeJobStore,
  createFakeRenderer,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

describe("createPdfJobPoller post-cursor abort guard", () => {
  it("stops before settleClinic when abort lands after cursor.next resolves with a clinic", async () => {
    const [clinicId] = makeClinicIds(1);
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const logs = createLogCapture();
    const renderer = createFakeRenderer();
    const store = createFakeJobStore();
    const execute = vi.fn();
    const onRetired = vi.fn();
    const pageDeferred = createDeferred<readonly string[]>();
    let stopPromise: Promise<void> | undefined;
    const finder = {
      page: vi.fn(() => {
        void pageDeferred.promise.then(() => {
          queueMicrotask(() => {
            queueMicrotask(() => {
              stopPromise = poller.stop();
            });
          });
        });
        return pageDeferred.promise;
      }),
    };

    const poller = createPdfJobPoller({
      finder,
      renderer,
      store,
      execute,
      logger: logs.logger,
      monotonicNow: clock.now,
      onRetired,
      timers: harness.timers,
    });

    poller.start();
    harness.fireNext();
    await flushMicrotasks();

    pageDeferred.resolve([clinicId!]);
    await flushMicrotasks();
    await stopPromise;

    expect(store.claimNext).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(onRetired).not.toHaveBeenCalled();
    expect(logs.lines()).toEqual([]);
  });

  it("stops before concludeCycle when abort lands after cursor.next resolves with empty page", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const logs = createLogCapture();
    const renderer = createFakeRenderer();
    const store = createFakeJobStore();
    const pageDeferred = createDeferred<readonly string[]>();
    let stopPromise: Promise<void> | undefined;
    const finder = {
      page: vi.fn(() => {
        void pageDeferred.promise.then(() => {
          queueMicrotask(() => {
            queueMicrotask(() => {
              stopPromise = poller.stop();
            });
          });
        });
        return pageDeferred.promise;
      }),
    };

    const poller = createPdfJobPoller({
      finder,
      renderer,
      store,
      execute: vi.fn(),
      logger: logs.logger,
      monotonicNow: clock.now,
      onRetired: vi.fn(),
      timers: harness.timers,
    });

    poller.start();
    harness.fireNext();
    await flushMicrotasks();

    pageDeferred.resolve([]);
    await flushMicrotasks();
    await stopPromise;

    expect(store.claimNext).not.toHaveBeenCalled();
    expect(harness.pending()).toEqual([]);
    expect(logs.lines()).toEqual([]);
  });
});
