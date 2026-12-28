import { S3Client } from "@aws-sdk/client-s3";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Database, Tx } from "@eyadex/db";

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";
import { createApp } from "../../app.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  type AuthorizationInvalidator,
} from "../../modules/identity/index.ts";
import { closeHarness } from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { patientIn } from "../../modules/medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
} from "../../modules/billing/__tests__/billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  downloadGet,
  downloadUrl,
  makePdfBytes,
  openDownloadHarness,
  seedDownloadBundle,
  waitFor,
} from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
} from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store, createGate } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import { DATABASE } from "../database.provider.ts";
import {
  captureApiLogs,
  clearAllPdfRateKeys,
  closeWith,
  expectApiConfigVars,
  expectBootStopped,
  loopbackPdfEnv,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Groups 7a (probe part), 7b, and 7c. Uses Redis DB 15.
const REDIS_URL = redisDbUrl(15);
const RENDERER = "d2-lifecycle-v1";
let redis: Redis;
let store: LoopbackS3Store;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);
});

beforeEach(async () => {
  store.reset();
  store.objects.clear();
  await clearAllPdfRateKeys(redis);
});

afterEach(() => {
  store.override = undefined;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await clearAllPdfRateKeys(redis);
  await store?.stop();
  await redis?.quit();
});

describe("invoice PDF boot lifecycle (Groups 7a probe, 7b, 7c)", () => {
  it("rejects prove(app) with INVOICE_PDF_READ_S3_BUCKET when store answers Enabled (7a probe)", async () => {
    store.versioningStatus = "Enabled";
    const boot = composeInvoicePdfs(loopbackPdfEnv(store, RENDERER));
    expect(boot).not.toBeNull();
    const h = await openDownloadHarness(boot!.facets, { REDIS_URL });
    try {
      let caught: unknown;
      try {
        await boot!.prove(h.app);
      } catch (error) {
        caught = error;
      }
      expectApiConfigVars(caught, ["INVOICE_PDF_READ_S3_BUCKET"]);
      expect(store.requests).toHaveLength(1);
      expect(store.requests[0]?.operation).toBe("GetBucketVersioning");
    } finally {
      await closeHarness(h);
      await boot!.release();
    }
  });

  it("cuts a held probe on release() and on SIGTERM through a real Nest app with clean shutdown lines (7b)", async () => {
    const destroySpy = vi.spyOn(S3Client.prototype, "destroy");
    const gate = createGate();
    const closed = createGate();
    store.override = (req, res, recorded) => {
      if (recorded.operation !== "GetBucketVersioning") return false;
      req.once("close", () => closed.arrive());
      gate.arrive();
      void gate.held.then(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(
            '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></VersioningConfiguration>',
          );
        }
      });
      return true;
    };

    const boot = composeInvoicePdfs(loopbackPdfEnv(store, RENDERER));
    expect(boot).not.toBeNull();
    const logs = captureApiLogs();
    const app = await createApp(
      {
        mountAuth: true,
        mountClinic: true,
        ...boot!.facets,
        onShutdown: () => boot!.release(),
      },
      { logger: logs.logger },
    );

    let arrived = false;
    const provePromise = boot!.prove(app);
    const proveCheck = expectBootStopped(provePromise);
    proveCheck.catch(() => undefined);
    await Promise.race([
      gate.arrived.then(() => {
        arrived = true;
      }),
      provePromise.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    if (!arrived) {
      await app.close();
      await proveCheck;
      expect(arrived).toBe(true);
    }
    const closing = closeWith(app, "SIGTERM");
    await closed.arrived;
    gate.release();
    await closing;
    await proveCheck;

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(logs.lines.map((line) => line["msg"])).toEqual([
      "api shutdown started",
      "api shutdown completed",
    ]);
  });

  it.each(["SIGTERM", "app.close()"] as const)(
    "aborts two held downloads on %s, settles them before DB close, destroys client once afterwards, and logs clean shutdown (7c)",
    async (trigger) => {
      const destroySpy = vi.spyOn(S3Client.prototype, "destroy");
      const boot = composeInvoicePdfs(loopbackPdfEnv(store, RENDERER));
      expect(boot).not.toBeNull();
      const h = await openDownloadHarness(boot!.facets, { REDIS_URL });
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const patientId = await patientIn(h, C, C.branchD);
      const invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
      const gen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: invoice.id,
      });
      const plain = makePdfBytes(512);
      const seeded = await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        byteLength: plain.byteLength,
      });
      const sealed = await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain);
      store.objects.set(seeded.storageKey, {
        bytes: sealed.ciphertext,
        contentLength: sealed.storedLength,
        contentType: "application/octet-stream",
      });

      const logs = captureApiLogs();
      const app = await createApp(
        {
          mountAuth: true,
          mountClinic: true,
          ...boot!.facets,
          onShutdown: () => boot!.release(),
        },
        { logger: logs.logger },
      );

      const timeline: string[] = [];
      let dbClosed = false;
      let tenantActive = 0;
      let tenantActiveAtClose = -1;
      let tenantAfterClose = 0;
      const db = app.get<Database>(DATABASE);
      const originalClose = db.close.bind(db);
      const originalTenant = db.withTenant.bind(db);
      (db as { withTenant: Database["withTenant"] }).withTenant = <U>(
        clinicId: string,
        fn: (tx: Tx) => Promise<U>,
      ) => {
        if (dbClosed) tenantAfterClose += 1;
        tenantActive += 1;
        return originalTenant(clinicId, fn).finally(() => {
          tenantActive -= 1;
          timeline.push("tenant:settled");
        });
      };
      (db as { close: Database["close"] }).close = async () => {
        dbClosed = true;
        tenantActiveAtClose = tenantActive;
        timeline.push("db:close");
        await originalClose();
      };
      destroySpy.mockImplementation(() => {
        timeline.push("s3:destroy");
      });

      const gates = [createGate(), createGate()];
      const closed = [createGate(), createGate()];
      let index = 0;
      store.override = (req, _res, recorded) => {
        if (recorded.operation !== "GetObject" || index >= 2) return false;
        const current = index++;
        req.once("close", () => closed[current]!.arrive());
        gates[current]!.arrive();
        return true;
      };

      const d1 = downloadGet({ ...h, app }, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      const d2 = downloadGet({ ...h, app }, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      let arrived = false;
      await waitFor(
        Promise.race([
          Promise.all([gates[0]!.arrived, gates[1]!.arrived]).then(() => {
            arrived = true;
          }),
          Promise.allSettled([d1, d2]).then(() => undefined),
        ]),
        "two held downloads at store",
      );
      if (!arrived) {
        await app.close();
        await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
        await closeHarness(h);
        expect(arrived, "both downloads must reach loopback GetObject").toBe(true);
      }

      const closing = trigger === "SIGTERM" ? closeWith(app, "SIGTERM") : app.close();
      await waitFor(
        Promise.all([closed[0]!.arrived, closed[1]!.arrived]),
        "both store requests cut",
      );
      await closing;
      await Promise.allSettled([d1, d2]);

      const dbCloseIdx = timeline.indexOf("db:close");
      const destroyIdx = timeline.indexOf("s3:destroy");
      const lastTenantSettled = timeline.lastIndexOf("tenant:settled");
      expect(dbCloseIdx).toBeGreaterThan(-1);
      expect(destroyIdx).toBeGreaterThan(-1);
      expect(tenantActiveAtClose).toBe(0);
      expect(lastTenantSettled).toBeLessThan(dbCloseIdx);
      expect(lastTenantSettled).toBeLessThan(destroyIdx);
      expect(tenantAfterClose).toBe(0);
      expect(destroySpy).toHaveBeenCalledTimes(1);
      const msgs = logs.lines.map((line) => line["msg"]);
      // Aborted in-flight downloads log "request completed" before shutdown finishes; the two
      // shutdown lines must still appear once each, in order, and last.
      expect(msgs.slice(-2)).toEqual(["api shutdown started", "api shutdown completed"]);
      expect(msgs.filter((msg) => msg === "api shutdown started")).toHaveLength(1);
      expect(msgs.filter((msg) => msg === "api shutdown completed")).toHaveLength(1);

      await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
      await closeHarness(h);
    },
  );
});
