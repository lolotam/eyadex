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
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { setArtifactState } from "./invoice-pdf-download-seeds.ts";
import { openAsyncOwner, waitForBlockedByPid } from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// B9: ordered FOR UPDATE / FOR SHARE lock order with two extra connections and NOWAIT probes (Redis DB 12).
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-locks-v1";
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
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  const code = (caught as { code?: string }).code;
  const message = String((caught as { message?: string }).message ?? "");
  expect(code === "55P03" || /could not obtain lock/i.test(message)).toBe(true);
}

describe("invoice PDF download lock order and mutation under lock (B9)", () => {
  it("holds job and upload locks while waiting on artifact, and refuses mutated artifact on commit", async () => {
    const { seeded } = await seedReady();
    const blocker = openAsyncOwner();
    const probe = openAsyncOwner();
    const release = createDeferred<void>();
    const locked = createDeferred<number>();
    const since = new Date();

    let blockingTx: Promise<void> | undefined;
    try {
      blockingTx = blocker.begin(async (tx) => {
        const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`SELECT id FROM invoice_pdf_artifacts
          WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE`;
        locked.resolve(p!.pid);
        await release.promise;
        await setArtifactState(tx, C.clinicId, seeded.artifactId, "expired");
      });

      const blockerPid = await locked.promise;
      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      await waitForBlockedByPid(probe, blockerPid, 5_000);

      // While blocked on artifact, job and upload_attempt rows must already be locked.
      await expectNowaitLocked(
        () =>
          probe`SELECT id FROM invoice_pdf_jobs
            WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId} FOR UPDATE NOWAIT`,
      );
      await expectNowaitLocked(
        () =>
          probe`SELECT id FROM invoice_pdf_upload_attempts
            WHERE clinic_id = ${C.clinicId} AND id = ${seeded.uploadId} FOR UPDATE NOWAIT`,
      );

      release.resolve();
      await blockingTx;
      expectRefusalNoDocument(await pending, 503, "pdf_render_failed");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      release.resolve();
      await blockingTx?.catch(() => undefined);
      await blocker.end({ timeout: 2 });
      await probe.end({ timeout: 2 });
    }
  });

  it("does not lock the artifact row while waiting on the upload attempt row and returns 200 (P2-19)", async () => {
    const { seeded, plain } = await seedReady();
    const blocker = openAsyncOwner();
    const probe = openAsyncOwner();
    const release = createDeferred<void>();
    const locked = createDeferred<number>();
    let blockingTx: Promise<void> | undefined;

    try {
      blockingTx = blocker.begin(async (tx) => {
        const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`SELECT id FROM invoice_pdf_upload_attempts
          WHERE clinic_id = ${C.clinicId} AND id = ${seeded.uploadId} FOR UPDATE`;
        locked.resolve(p!.pid);
        await release.promise;
      });

      const blockerPid = await locked.promise;
      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      await waitForBlockedByPid(probe, blockerPid, 5_000);

      const [row] = await probe<{ id: string }[]>`
        SELECT id FROM invoice_pdf_artifacts
        WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE NOWAIT`;
      expect(row?.id).toBe(seeded.artifactId);

      release.resolve();
      await blockingTx;
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.equals(plain)).toBe(true);
    } finally {
      release.resolve();
      await blockingTx?.catch(() => undefined);
      await blocker.end({ timeout: 2 });
      await probe.end({ timeout: 2 });
    }
  });
});
