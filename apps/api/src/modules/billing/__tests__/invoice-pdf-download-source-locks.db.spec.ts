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
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { openAsyncOwner, waitForBlockedByPid } from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P1-10: full pass 2 share-lock order across source rows (patient -> invoice -> branch -> clinic -> job -> upload -> artifact).
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-src-locks-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };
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
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  await clearDownloadRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  store.calls.length = 0;
  sealedByKey.clear();
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

async function seedReady() {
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
  return { seeded, plain };
}

async function expectNowaitLocked(run: () => Promise<unknown>) {
  const caught = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(caught).toBeDefined();
  const code = (caught as { code?: string }).code;
  const message = String((caught as { message?: string }).message ?? "");
  expect(code === "55P03" || /could not obtain lock/i.test(message)).toBe(true);
}

describe("invoice PDF download full pass 2 lock order (P1-10)", () => {
  it.each(["invoices", "branches", "clinics", "invoice_pdf_jobs"] as const)(
    "locks predecessors and leaves successors unlocked while blocked on %s",
    async (heldTable) => {
      const { seeded, plain } = await seedReady();
      const blocker = openAsyncOwner();
      const probe = openAsyncOwner();
      const release = createDeferred<void>();
      const locked = createDeferred<number>();
      let blockingTx: Promise<void> | undefined;
      try {
        blockingTx = blocker.begin(async (tx) => {
          const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (heldTable === "invoices") {
            await tx`SELECT id FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoice.id} FOR UPDATE`;
          } else if (heldTable === "branches") {
            await tx`SELECT id FROM branches WHERE clinic_id = ${C.clinicId} AND id = ${C.branchD} FOR UPDATE`;
          } else if (heldTable === "clinics") {
            await tx`SELECT id FROM clinics WHERE id = ${C.clinicId} FOR UPDATE`;
          } else {
            await tx`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId} FOR UPDATE`;
          }
          locked.resolve(p!.pid);
          await release.promise;
        });

        const blockerPid = await locked.promise;
        const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
        await waitForBlockedByPid(probe, blockerPid, 5_000);

        const order = [
          "patients",
          "invoices",
          "branches",
          "clinics",
          "invoice_pdf_jobs",
          "invoice_pdf_upload_attempts",
          "invoice_pdf_artifacts",
        ] as const;
        const heldIdx = order.indexOf(heldTable);
        const probeRow = async (tbl: (typeof order)[number]) => {
          if (tbl === "patients")
            return probe`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${patientId} FOR UPDATE NOWAIT`;
          if (tbl === "invoices")
            return probe`SELECT id FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoice.id} FOR UPDATE NOWAIT`;
          if (tbl === "branches")
            return probe`SELECT id FROM branches WHERE clinic_id = ${C.clinicId} AND id = ${C.branchD} FOR UPDATE NOWAIT`;
          if (tbl === "clinics")
            return probe`SELECT id FROM clinics WHERE id = ${C.clinicId} FOR UPDATE NOWAIT`;
          if (tbl === "invoice_pdf_jobs")
            return probe`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId} FOR UPDATE NOWAIT`;
          if (tbl === "invoice_pdf_upload_attempts")
            return probe`SELECT id FROM invoice_pdf_upload_attempts WHERE clinic_id = ${C.clinicId} AND id = ${seeded.uploadId} FOR UPDATE NOWAIT`;
          return probe`SELECT id FROM invoice_pdf_artifacts WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE NOWAIT`;
        };
        for (let i = 0; i < heldIdx; i++) {
          await expectNowaitLocked(() => probeRow(order[i]!));
        }
        for (let i = heldIdx + 1; i < order.length; i++) {
          await probeRow(order[i]!);
        }

        release.resolve();
        await blockingTx;
        expectPdfDownloadHeaders(await pending, invoice.number, plain);
      } finally {
        release.resolve();
        await blockingTx?.catch(() => undefined);
        await blocker.end({ timeout: 2 });
        await probe.end({ timeout: 2 });
      }
    },
  );
});
