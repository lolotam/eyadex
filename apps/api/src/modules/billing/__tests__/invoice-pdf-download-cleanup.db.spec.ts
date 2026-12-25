import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { withIsolatedTmpDir } from "./invoice-pdf-object-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

const fsControl = vi.hoisted(() => ({
  armed: false,
}));

const readerSpy = vi.hoisted(() => ({
  targets: [] as Array<Record<string, unknown>>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      const path = String(args[0]);
      if (fsControl.armed && path.includes("eyadex-sealed-")) {
        throw new Error("simulated_spool_rm_failure");
      }
      return actual.rm(...args);
    },
  };
});

vi.mock("../use-cases/download-invoice-pdf/read-invoice-pdf.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../use-cases/download-invoice-pdf/read-invoice-pdf.ts")>();
  return {
    ...actual,
    readInvoicePdf: (
      deps: Parameters<typeof actual.readInvoicePdf>[0],
      target: Parameters<typeof actual.readInvoicePdf>[1],
      signal: Parameters<typeof actual.readInvoicePdf>[2],
      hooks?: Parameters<typeof actual.readInvoicePdf>[3],
    ) => {
      readerSpy.targets.push({ ...target });
      return actual.readInvoicePdf(deps, target, signal, hooks);
    },
  };
});

// B13: app-level cleanup failure latch, single log alert, non-ready unaffected, exact 6 target fields (Redis DB 11).
const REDIS_URL = redisDbUrl(11);
const RENDERER = "c2-cleanup-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let readyInvoice: { id: string; number: string };
let queuedInvoice: { id: string; number: string };
const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

const store = createDownloadObjects((key) => {
  const item = sealedByKey.get(key);
  if (!item) throw new Error("missing_object");
  return streamOf(item.ciphertext, item.storedLength);
});

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness(
    { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
    { REDIS_URL },
  );
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  readyInvoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
  queuedInvoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  fsControl.armed = false;
  readerSpy.targets.length = 0;
  store.calls.length = 0;
  sealedByKey.clear();
  h.logs.length = 0;
  await clearDownloadRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, readyInvoice.id);
  await clearInvoiceJobs(h.owner, C.clinicId, queuedInvoice.id);
});

afterEach(() => {
  fsControl.armed = false;
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  // The capacity counter is global: a queued job left behind takes a slot from every later spec.
  await clearInvoiceJobs(h.owner, C.clinicId, readyInvoice.id);
  await clearInvoiceJobs(h.owner, C.clinicId, queuedInvoice.id);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF download cleanup failure latch and target shape (B13)", () => {
  it("latches on spool rm failure with one alert log, blocks next ready GET without calling store, and leaves queued on 409", async () => {
    await withIsolatedTmpDir(async () => {
      const readyGen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: readyInvoice.id,
      });
      const plain = makePdfBytes(512);
      const seeded = await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: readyInvoice.id,
        version: readyGen.version,
        revision: readyGen.revision,
        byteLength: plain.byteLength,
      });
      sealedByKey.set(
        seeded.storageKey,
        await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
      );

      const queuedGen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: queuedInvoice.id,
      });
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: queuedInvoice.id,
        version: queuedGen.version,
        revision: queuedGen.revision,
        status: "queued",
      });

      const since = new Date();
      // (a) Armed failing rm triggers cleanup failure -> unmarked 503 + single fixed log event.
      fsControl.armed = true;
      let first;
      try {
        first = await downloadGet(h, downloadUrl(readyInvoice.id), { cookie: C.admin.cookie });
      } finally {
        fsControl.armed = false;
      }
      expectRefusalNoDocument(first, 503, "pdf_render_failed");
      expect(first.json()["details"]).toBeUndefined();
      expect(
        h.logs.filter((line) => line.includes("invoice pdf reader cleanup failed")),
      ).toHaveLength(1);
      expect(store.calls).toHaveLength(1);

      // (d) Exact 6 target fields passed to readInvoicePdf.
      expect(readerSpy.targets).toHaveLength(1);
      expect(Object.keys(readerSpy.targets[0]!).sort()).toEqual([
        "byteLength",
        "cipherKeyVersion",
        "clinicId",
        "jobId",
        "storageKey",
        "uploadId",
      ]);

      // (b) Disarming rm does NOT reset the latch: second ready GET refuses with zero store calls and still 1 alert.
      const second = await downloadGet(h, downloadUrl(readyInvoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(second, 503, "pdf_render_failed");
      expect(store.calls).toHaveLength(1);
      expect(
        h.logs.filter((line) => line.includes("invoice pdf reader cleanup failed")),
      ).toHaveLength(1);

      // (c) Non-ready queued invoice still answers 409 pdf_pending and no audit rows exist.
      const queued = await downloadGet(h, downloadUrl(queuedInvoice.id), {
        cookie: C.admin.cookie,
      });
      expectRefusalNoDocument(queued, 409, "pdf_pending");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    });
  });
});
