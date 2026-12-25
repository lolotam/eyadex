import type { Database } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import { fieldCipherFromEnv } from "@eyadex/secrets";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  PgBillingExportAccess,
  type AuthorizationInvalidator,
} from "../../identity/index.ts";
import {
  closeHarness,
  MEDICAL_KEYS,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { PgBillingPatients, PgPdfPatientRevision } from "../../patients/index.ts";
import { PgPdfHeaderRevisions } from "../../tenancy/index.ts";
import { PgInvoicePdfState } from "../persistence/pg-invoice-pdf-state.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { InvoicePdfDownloadState } from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { DownloadInvoicePdf } from "../use-cases/download-invoice-pdf/download-invoice-pdf.ts";
import { InvoicePdfReads } from "../use-cases/download-invoice-pdf/invoice-pdf-reads.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  createDownloadObjects,
  makePdfBytes,
  openDownloadHarness,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { sqlTextOf } from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P1-1 / B6: exact access.read counts [2, 2] = 4 for clinic scope, and pass 1 takes zero row locks (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-b6-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let db: Database;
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
  h = await openDownloadHarness({}, { REDIS_URL });
  db = h.app.get<Database>(DATABASE);
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  store.calls.length = 0;
  sealedByKey.clear();
});

afterAll(async () => {
  await closeHarness(h);
  await redis?.quit();
});

describe("DownloadInvoicePdf access count and pass 1 locklessness (B6 / P1-1)", () => {
  it("calls access.read [2, 2] (4 total) for clinic scope and calls no locking reader on pass 1", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    const plain = makePdfBytes(256);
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

    const perTx: number[] = [];
    const pass1Sql: string[] = [];
    let current = -1;
    const wrappedDb = {
      withTenant: <R>(clinicId: string, fn: Parameters<Database["withTenant"]>[1]) => {
        perTx.push(0);
        current = perTx.length - 1;
        return db.withTenant(clinicId, (tx) => {
          const proxy = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === "execute" && current === 0) {
                return (q: unknown) => {
                  pass1Sql.push(sqlTextOf(q));
                  return target.execute(q as Parameters<typeof tx.execute>[0]);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return fn(proxy);
        }) as Promise<R>;
      },
    } as unknown as Database;

    const realAccess = new PgBillingExportAccess();
    const access: InvoicePdfAccessReader = {
      read: (tx, clinicId, userId) => {
        if (current >= 0) perTx[current] = (perTx[current] ?? 0) + 1;
        return realAccess.read(tx, clinicId, userId);
      },
    };
    const realPatientRev = new PgPdfPatientRevision() as PdfPatientRevision & {
      lockShared?: PdfPatientRevision["read"];
    };
    const lockSharedCalls: number[] = [];
    const patientRevision = {
      read: (tx: Parameters<PdfPatientRevision["read"]>[0], cId: string, pId: string) =>
        realPatientRev.read(tx, cId, pId),
      lockShared: vi.fn(
        (tx: Parameters<PdfPatientRevision["read"]>[0], cId: string, pId: string) => {
          lockSharedCalls.push(current);
          if (current === 0) throw new Error("pass 1 must never call lockShared");
          return realPatientRev.lockShared
            ? realPatientRev.lockShared(tx, cId, pId)
            : realPatientRev.read(tx, cId, pId);
        },
      ),
    } as unknown as PdfPatientRevision;

    const realHeader = new PgPdfHeaderRevisions();
    const headerCalls: number[] = [];
    const headerRevisions: PdfHeaderRevisions = {
      peek: (tx, cId, bId) => realHeader.peek(tx, cId, bId),
      read: vi.fn((tx, cId, bId) => {
        headerCalls.push(current);
        if (current === 0) throw new Error("pass 1 must never call headerRevisions.read");
        return realHeader.read(tx, cId, bId);
      }),
    };

    const realState = new PgInvoicePdfState() as unknown as InvoicePdfDownloadState;
    const lockBundleCalls: number[] = [];
    const state: InvoicePdfDownloadState = {
      read: (tx, g) => realState.read(tx, g),
      readBundle: (tx, g) => realState.readBundle(tx, g),
      stillLive: (tx, c) => realState.stillLive(tx, c),
      lockBundle: vi.fn((tx, c) => {
        lockBundleCalls.push(current);
        if (current === 0) throw new Error("pass 1 must never call lockBundle");
        return realState.lockBundle(tx, c);
      }),
    };

    const download = new DownloadInvoicePdf({
      db: wrappedDb,
      access,
      patients: new PgBillingPatients(),
      patientRevision,
      headerRevisions,
      state,
      runtime: { rendererRevision: RENDERER, objects: store.objects },
      clock: { now: () => new Date() },
      ids: systemUuidV7(),
      cipher: fieldCipherFromEnv({ ...MEDICAL_KEYS }),
      reads: new InvoicePdfReads(),
    });

    const result = await download.open(
      {
        clinicId: C.clinicId,
        userId: C.admin.userId,
        membershipId: C.admin.memberId,
        permissions: ["view:invoices:clinic"],
        member: { all: true },
      },
      invoice.id,
      new AbortController().signal,
    );
    try {
      expect(result.pdf.equals(plain)).toBe(true);
      expect(perTx).toEqual([2, 2]);
      expect(lockSharedCalls).toEqual([1]);
      expect(headerCalls).toEqual([1]);
      expect(lockBundleCalls).toEqual([1]);
      // The text of every statement of the first transaction, so a lock there cannot hide as an object.
      expect(pass1Sql.length).toBeGreaterThan(0);
      expect(pass1Sql.some((s) => /\bFOR\s+SHARE\b/i.test(s))).toBe(false);
    } finally {
      result.release();
    }
  });
});
