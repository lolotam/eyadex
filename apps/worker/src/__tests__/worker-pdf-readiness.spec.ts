import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createInvoicePdfRuntime } from "../invoice-pdfs/invoice-pdfs.ts";
import {
  fakeDatabase,
  fakeOutbox,
  validPdfDatabaseUrls,
  validPdfEnv,
} from "../invoice-pdfs/__tests__/pdf-runtime-fixtures.ts";
import {
  createClock,
  createDeferred,
  createFakeTimers,
} from "../invoice-pdfs/__tests__/pdf-schedule-fixtures.ts";
import { createWorker } from "../worker.ts";
import { createFakeResources, createWorkerLogCapture } from "./worker-lifecycle-fixtures.ts";

let app: NestFastifyApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function buildPdf() {
  const clock = createClock();
  const harness = createFakeTimers(clock);
  const logs = createWorkerLogCapture();
  const resources = createFakeResources();
  const pdf = createInvoicePdfRuntime({
    env: validPdfEnv(),
    databaseUrls: validPdfDatabaseUrls(),
    platform: fakeDatabase(),
    outbox: fakeOutbox(),
    ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
    monotonicNow: clock.now,
    wallNow: () => 1_700_000_000_000,
    logger: logs.logger,
    onRetired: vi.fn(),
    timers: harness.timers,
    openResources: (async () => resources) as never,
  })!;
  return { pdf, resources, logs };
}

describe("worker /health/ready invoicePdf integration", () => {
  it("omits invoicePdf when disabled and returns 200 with exact 3 legacy keys", async () => {
    const logs = createWorkerLogCapture();
    app = await createWorker(
      {
        readiness: {
          app: async () => undefined,
          dispatcher: async () => undefined,
          platform: async () => undefined,
        },
      },
      logs.logger,
    );
    const res = await app.inject({ method: "GET", url: "/health/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "ok",
      pools: { app: "up", dispatcher: "up", platform: "up" },
    });
    expect(Object.keys(res.json().pools).sort()).toEqual(["app", "dispatcher", "platform"]);
  });

  it("reports invoicePdf down before activate, up while running, and down after stop", async () => {
    const { pdf, resources, logs } = buildPdf();
    app = await createWorker(
      {
        readiness: {
          app: async () => undefined,
          dispatcher: async () => undefined,
          platform: async () => undefined,
          invoicePdf: pdf.readiness,
        },
      },
      logs.logger,
    );

    const beforeStart = await app.inject({ method: "GET", url: "/health/ready" });
    expect(beforeStart.statusCode).toBe(503);
    expect(beforeStart.json()).toEqual({
      status: "unavailable",
      pools: { app: "up", dispatcher: "up", platform: "up", invoicePdf: "down" },
    });

    await pdf.start(new AbortController().signal);
    const prepared = await app.inject({ method: "GET", url: "/health/ready" });
    expect(prepared.statusCode).toBe(503);
    expect(prepared.json().pools.invoicePdf).toBe("down");

    pdf.activate();
    const running = await app.inject({ method: "GET", url: "/health/ready" });
    expect(running.statusCode).toBe(200);
    expect(running.json()).toEqual({
      status: "ok",
      pools: { app: "up", dispatcher: "up", platform: "up", invoicePdf: "up" },
    });

    resources.ping.mockRejectedValueOnce(new Error("ping-down"));
    const pingFailed = await app.inject({ method: "GET", url: "/health/ready" });
    expect(pingFailed.statusCode).toBe(503);
    expect(pingFailed.json().pools.invoicePdf).toBe("down");

    await pdf.stop();
    const stopped = await app.inject({ method: "GET", url: "/health/ready" });
    expect(stopped.statusCode).toBe(503);
    expect(stopped.json().pools.invoicePdf).toBe("down");
    await pdf.close();
  });

  it("rechecks state after resources.ping() when stop() lands mid-ping", async () => {
    const { pdf, resources, logs } = buildPdf();
    app = await createWorker(
      {
        readiness: {
          app: async () => undefined,
          dispatcher: async () => undefined,
          platform: async () => undefined,
          invoicePdf: pdf.readiness,
        },
      },
      logs.logger,
    );
    await pdf.start(new AbortController().signal);
    pdf.activate();

    const pingStarted = createDeferred<void>();
    const pingDeferred = createDeferred<void>();
    resources.ping.mockImplementationOnce(() => {
      pingStarted.resolve();
      return pingDeferred.promise;
    });
    const req = app.inject({ method: "GET", url: "/health/ready" });
    await pingStarted.promise;
    const stopPromise = pdf.stop();
    pingDeferred.resolve();

    const res = await req;
    await stopPromise;
    expect(res.statusCode).toBe(503);
    expect(res.json().pools.invoicePdf).toBe("down");
    await pdf.close();
  });
});
