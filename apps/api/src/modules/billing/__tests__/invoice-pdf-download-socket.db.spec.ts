import http from "node:http";
import { Readable } from "node:stream";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  clearDownloadRateKeys,
  createDeferred,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectPdfDownloadHeaders,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// B14, B15, P2-12: socket disconnect proves BOTH slots simultaneously free; app.close() drains in finally.
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-socket-v1";
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
});

beforeEach(async () => {
  await clearDownloadRateKeys(redis);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await redis?.quit();
});

describe("invoice PDF download real socket disconnect and shutdown drain (B14 / B15 / P2-12)", () => {
  it("aborts object read on socket disconnect, destroys body, writes no audit, and frees BOTH slots simultaneously (P2-12)", async () => {
    const gate0 = createDeferred<void>();
    const entered0 = createDeferred<void>();
    const aborted = createDeferred<void>();
    const bodyDestroyed = createDeferred<void>();
    const followEntered = [createDeferred<void>(), createDeferred<void>()];
    const followGate = createDeferred<void>();
    const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

    const store = createDownloadObjects(async (key, signal, index) => {
      if (index === 0) {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        entered0.resolve();
        await gate0.promise;
        const source = new Readable({
          read() {},
          destroy(err, cb) {
            bodyDestroyed.resolve();
            cb(err);
          },
        });
        return { source, storedLength: sealedByKey.get(key)!.storedLength };
      }
      followEntered[index - 1]?.resolve();
      await followGate.promise;
      const item = sealedByKey.get(key)!;
      return streamOf(item.ciphertext, item.storedLength);
    });

    const h: Harness = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    let req: http.ClientRequest | undefined;
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C: FinanceClinic = await financeClinic(h, inv);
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
      sealedByKey.set(
        seeded.storageKey,
        await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
      );

      await h.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = h.app.getHttpServer().address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const since = new Date();

      req = http.request({
        host: "127.0.0.1",
        port,
        path: downloadUrl(invoice.id),
        method: "GET",
        headers: {
          host: "app.eyadex.test",
          origin: "https://app.eyadex.test",
          cookie: C.admin.cookie,
        },
      });
      req.on("error", () => undefined);
      req.end();

      await waitFor(entered0.promise, "objects.get before socket destroy");
      req.destroy();
      await waitFor(aborted.promise, "signal abort after socket destroy");
      gate0.resolve();
      await waitFor(bodyDestroyed.promise, "late body destroy after abort");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);

      // Gate BOTH follow-up reads until both are inside objects.get concurrently.
      const p1 = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      const p2 = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      await waitFor(
        Promise.all([followEntered[0]!.promise, followEntered[1]!.promise]),
        "two concurrent follow-up objects.get calls",
      );
      followGate.resolve();
      const [first, second] = await Promise.all([p1, p2]);
      expectPdfDownloadHeaders(first, invoice.number, plain);
      expectPdfDownloadHeaders(second, invoice.number, plain);
    } finally {
      req?.destroy();
      gate0.resolve();
      followGate.resolve();
      await closeHarness(h);
    }
  });

  it("app.close() aborts a paused object read, destroys its body, and resolves cleanly (B15 / P2-12)", async () => {
    const gate = createDeferred<void>();
    const entered = createDeferred<void>();
    const aborted = createDeferred<void>();
    const destroyed = createDeferred<void>();
    const store = createDownloadObjects(async (_key, signal) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted.resolve();
          gate.resolve();
        },
        { once: true },
      );
      entered.resolve();
      await gate.promise;
      const source = new Readable({
        read() {},
        destroy(err, cb) {
          destroyed.resolve();
          cb(err);
        },
      });
      return { source, storedLength: 1024 };
    });

    const h: Harness = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    let closed = false;
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C: FinanceClinic = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const patientId = await patientIn(h, C, C.branchD);
      const invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
      const gen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: invoice.id,
      });
      await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        byteLength: 512,
      });

      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }).catch(
        () => null,
      );
      await waitFor(entered.promise, "objects.get before app.close()");
      await waitFor(closeHarness(h), "app.close() drain");
      closed = true;
      await waitFor(pending, "aborted request completion");
      await waitFor(aborted.promise, "signal abort on app.close()");
      await waitFor(destroyed.promise, "body destroy on app.close()");
    } finally {
      gate.resolve();
      if (!closed) await closeHarness(h);
    }
  });
});
