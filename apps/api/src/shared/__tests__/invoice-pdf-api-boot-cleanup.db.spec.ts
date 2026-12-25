import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { composeInvoicePdfs, type InvoicePdfBoot } from "../../app-invoice-pdfs.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  type AuthorizationInvalidator,
} from "../../modules/identity/index.ts";
import {
  closeHarness,
  type Harness,
} from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { patientIn } from "../../modules/medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "../../modules/billing/__tests__/billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  downloadGet,
  downloadUrl,
  expectPdfDownloadHeaders,
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  seedDownloadBundle,
  waitFor,
} from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import { withIsolatedTmpDir } from "../../modules/billing/__tests__/invoice-pdf-object-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
} from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store, createGate } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import { clearAllPdfRateKeys, loopbackPdfEnv } from "./invoice-pdf-api-boot-fixtures.ts";

const fsControl = vi.hoisted(() => ({ armed: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fsControl.armed && String(args[0]).includes("eyadex-sealed-")) {
        throw new Error("simulated_boot_spool_rm_failure");
      }
      return actual.rm(...args);
    },
  };
});

// Group 6c: two slots with busy/2 + reuse, and cleanup failure latch through the real composition. Redis DB 14.
const REDIS_URL = redisDbUrl(14);
const RENDERER = "d2-wiring-slots-v1";
let redis: Redis;
let store: LoopbackS3Store;
let boot: InvoicePdfBoot;
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);

  const composed = composeInvoicePdfs(loopbackPdfEnv(store, RENDERER));
  expect(composed).not.toBeNull();
  boot = composed!;
  h = await openDownloadHarness(boot.facets, { REDIS_URL });
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  fsControl.armed = false;
  store.reset();
  store.objects.clear();
  h.logs.length = 0;
  await clearAllPdfRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

// The job rows go after every test: nothing of this suite stays in the shared database (see the wiring spec).
afterEach(async () => {
  fsControl.armed = false;
  store.override = undefined;
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

afterAll(async () => {
  await clearAllPdfRateKeys(redis);
  await closeHarness(h);
  await boot?.release();
  await store?.stop();
  await redis?.quit();
});

describe("slots and cleanup latch through composeInvoicePdfs (Group 6c)", () => {
  it("enforces two slots with 503 pdf_busy Retry-After: 2, reuses them, and latches cleanup failures", async () => {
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

    const gates = [createGate(), createGate()];
    let active = 0;
    store.override = (_req, res, recorded) => {
      if (recorded.operation !== "GetObject" || active >= 2) return false;
      const gate = gates[active]!;
      active += 1;
      gate.arrive();
      void gate.held.then(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": sealed.storedLength,
          });
          res.end(sealed.ciphertext);
        }
      });
      return true;
    };

    const first = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    const second = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      let arrived = false;
      await waitFor(
        Promise.race([
          Promise.all([gates[0]!.arrived, gates[1]!.arrived]).then(() => {
            arrived = true;
          }),
          Promise.allSettled([first, second]).then(() => undefined),
        ]),
        "two held GetObject calls",
      );
      expect(arrived, "both downloads must reach loopback GetObject").toBe(true);
      const third = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(third, 503, "pdf_busy", { expectNoRetryAfter: false });
      expect(third.headers["retry-after"]).toBe("2");
    } finally {
      gates[0]!.release();
      gates[1]!.release();
    }
    expectPdfDownloadHeaders(await first, invoice.number, plain);
    expectPdfDownloadHeaders(await second, invoice.number, plain);
    store.override = undefined;
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      invoice.number,
      plain,
    );

    await withIsolatedTmpDir(async () => {
      const beforeCleanup = store.requests.length;
      fsControl.armed = true;
      let failed;
      try {
        failed = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      } finally {
        fsControl.armed = false;
      }
      expectRefusalNoDocument(failed, 503, "pdf_render_failed");
      expect(
        h.logs.filter((line) => line.includes("invoice pdf reader cleanup failed")),
      ).toHaveLength(1);
      expect(store.requests.length).toBe(beforeCleanup + 1);

      const blocked = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(blocked, 503, "pdf_render_failed");
      expect(store.requests.length).toBe(beforeCleanup + 1);
    });
  });
});
