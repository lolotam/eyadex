import { randomUUID } from "node:crypto";

import type { Database } from "@eyadex/db";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { PgInvoicePdfState } from "../persistence/pg-invoice-pdf-state.ts";
import type { PdfCandidate } from "../ports/invoice-pdf-state.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearDownloadRateKeys,
  createDeferred,
  openDownloadHarness,
  seedDownloadBundle,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { seedSecondAttemptBundle, shiftBundleExpiry } from "./invoice-pdf-download-seeds.ts";
import { openAsyncOwner } from "./invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// B10, P1-3, P1-4, P1-5, P3-2: PgInvoicePdfState.readBundle, stillLive (isolated clock check), and lockBundle happy + miss.
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-state-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let db: Database;
let patientId: string;
let invoice: { id: string; number: string };
const state = new PgInvoicePdfState();

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness({}, { REDIS_URL });
  db = h.app.get<Database>(DATABASE);
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  await clearDownloadRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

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

describe("PgInvoicePdfState download methods (B10 / P1-3 / P1-4 / P1-5)", () => {
  it("readBundle runs one statement, picks live over terminal, returns bundle only for complete ready (P1-3)", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    const fullGen = { clinicId: C.clinicId, invoiceId: invoice.id, ...gen };

    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      status: "failed",
    });
    const terminalResult = await db.withTenant(C.clinicId, (tx) => state.readBundle(tx, fullGen));
    expect(terminalResult.facts.live).toBeNull();
    expect(terminalResult.facts.terminal?.status).toBe("failed");
    expect(terminalResult.bundle).toBeNull();

    // Incomplete live ready -> bundle is null.
    await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      writerStopped: false,
    });
    const incomplete = await db.withTenant(C.clinicId, (tx) => state.readBundle(tx, fullGen));
    expect(incomplete.facts.live?.status).toBe("ready");
    expect(incomplete.bundle).toBeNull();

    // P1-3: lawful multi-attempt bundle (queued -> running(1,1) -> retry_wait -> running(2,2) -> ready).
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const seeded = await seedSecondAttemptBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      byteLength: 1024,
    });
    let executes = 0;
    const readyResult = await db.withTenant(C.clinicId, (tx) => {
      const proxy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return (query: unknown) => {
              executes += 1;
              return target.execute(query as Parameters<typeof tx.execute>[0]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return state.readBundle(proxy, fullGen);
    });
    expect(executes).toBe(1);
    expect(readyResult.facts.live?.jobId).toBe(seeded.jobId);
    expect(readyResult.bundle).toMatchObject({
      jobId: seeded.jobId,
      uploadId: seeded.uploadId,
      artifactId: seeded.artifactId,
      storageKey: seeded.storageKey,
      attempt: 2,
      fence: "2",
      cipherKeyVersion: 1,
      byteLength: 1024,
    });
    expect(readyResult.bundle?.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/);
  });

  it("stillLive isolates clock_timestamp() and ready_until equality checks (P1-4)", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    const fullGen = { clinicId: C.clinicId, invoiceId: invoice.id, ...gen };
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      byteLength: 1024,
    });
    const { bundle } = await db.withTenant(C.clinicId, (tx) => state.readBundle(tx, fullGen));
    const candidate: PdfCandidate = {
      ...fullGen,
      ...bundle!,
      patientId,
      branchId: C.branchD,
      number: invoice.number,
      status: "issued",
    };

    expect(await db.withTenant(C.clinicId, (tx) => state.stillLive(tx, candidate))).toBe(true);

    // 1 µs skew on ready_until -> expiryMirrored false and stillLive false.
    await shiftBundleExpiry(h.owner, C.clinicId, seeded.jobId, seeded.artifactId, 0, -1);
    expect(await db.withTenant(C.clinicId, (tx) => state.stillLive(tx, candidate))).toBe(false);

    // Shift both past, rebuild candidate with the shifted expiresAt -> isolates clock_timestamp() check.
    const shifted = await shiftBundleExpiry(
      h.owner,
      C.clinicId,
      seeded.jobId,
      seeded.artifactId,
      -90_000,
      0,
    );
    const pastCandidate: PdfCandidate = { ...candidate, expiresAt: shifted.expiresAt };
    expect(await db.withTenant(C.clinicId, (tx) => state.stillLive(tx, pastCandidate))).toBe(false);
    const pastRead = await db.withTenant(C.clinicId, (tx) => state.readBundle(tx, fullGen));
    expect(pastRead.bundle).toBeNull();
  });

  it("lockBundle returns true locking all three rows on happy path and stops on first miss (P1-5)", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    const fullGen = { clinicId: C.clinicId, invoiceId: invoice.id, ...gen };
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      byteLength: 1024,
    });
    const { bundle } = await db.withTenant(C.clinicId, (tx) => state.readBundle(tx, fullGen));
    const complete: PdfCandidate = {
      ...fullGen,
      ...bundle!,
      patientId,
      branchId: C.branchD,
      number: invoice.number,
      status: "issued",
    };
    const probe = openAsyncOwner();
    try {
      // Happy path: all three rows locked while tx stays open.
      const heldOk = createDeferred<void>();
      const relOk = createDeferred<void>();
      const txOk = db.withTenant(C.clinicId, async (tx) => {
        const ok = await state.lockBundle(tx, complete);
        heldOk.resolve();
        await relOk.promise;
        return ok;
      });
      try {
        await waitFor(heldOk.promise, "lockBundle happy path held open");
        await expectNowaitLocked(
          () =>
            probe`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId} FOR UPDATE NOWAIT`,
        );
        await expectNowaitLocked(
          () =>
            probe`SELECT id FROM invoice_pdf_upload_attempts WHERE clinic_id = ${C.clinicId} AND id = ${seeded.uploadId} FOR UPDATE NOWAIT`,
        );
        await expectNowaitLocked(
          () =>
            probe`SELECT id FROM invoice_pdf_artifacts WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE NOWAIT`,
        );
      } finally {
        relOk.resolve();
      }
      expect(await txOk).toBe(true);

      // Missing upload: job locked, artifact unlocked.
      const heldMiss = createDeferred<void>();
      const relMiss = createDeferred<void>();
      const txMiss = db.withTenant(C.clinicId, async (tx) => {
        const ok = await state.lockBundle(tx, { ...complete, uploadId: randomUUID() });
        heldMiss.resolve();
        await relMiss.promise;
        return ok;
      });
      try {
        await waitFor(heldMiss.promise, "lockBundle missing upload held open");
        await expectNowaitLocked(
          () =>
            probe`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId} FOR UPDATE NOWAIT`,
        );
        const [art] = await probe<
          { id: string }[]
        >`SELECT id FROM invoice_pdf_artifacts WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE NOWAIT`;
        expect(art?.id).toBe(seeded.artifactId);
      } finally {
        relMiss.resolve();
      }
      expect(await txMiss).toBe(false);
    } finally {
      await probe.end({ timeout: 2 });
    }
  });
});
