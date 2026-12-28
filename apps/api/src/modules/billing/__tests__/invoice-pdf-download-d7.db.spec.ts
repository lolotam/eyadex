import type { Database } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import { fieldCipherFromEnv } from "@eyadex/secrets";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { ApiError } from "../../../shared/errors.ts";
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
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { PgBillingPatients, PgPdfPatientRevision } from "../../patients/index.ts";
import { PgPdfHeaderRevisions } from "../../tenancy/index.ts";
import { PgInvoicePdfState } from "../persistence/pg-invoice-pdf-state.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import { DownloadInvoicePdf } from "../use-cases/download-invoice-pdf/download-invoice-pdf.ts";
import { InvoicePdfReads } from "../use-cases/download-invoice-pdf/invoice-pdf-reads.ts";
import {
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import { deleteRolePermissions } from "./invoice-pdf-download-access-seeds.ts";
import {
  buildHarnessSealedPdf,
  createDeferred,
  createDownloadObjects,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { cancelAppointment, insertDraftVisit } from "./invoice-pdf-download-seeds.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P1-2 / B6 (D7): pass 2 own appointment cancellation (read #7) and permission removal (read #8) (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-d7-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let invalidate: AuthorizationInvalidator;
let db: Database;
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
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
});

beforeEach(() => {
  store.calls.length = 0;
  sealedByKey.clear();
});

afterAll(async () => {
  await closeHarness(h);
  await redis?.quit();
});

function pausedAccess(targetRead: number) {
  const realAccess = new PgBillingExportAccess();
  const paused = createDeferred<void>();
  const release = createDeferred<void>();
  let total = 0;
  const access: InvoicePdfAccessReader = {
    async read(tx, clinicId, userId) {
      total += 1;
      if (total === targetRead) {
        paused.resolve();
        await release.promise;
      }
      return realAccess.read(tx, clinicId, userId);
    },
  };
  return { access, paused, release };
}

function buildDownload(access: InvoicePdfAccessReader) {
  return new DownloadInvoicePdf({
    db,
    access,
    patients: new PgBillingPatients(),
    patientRevision: new PgPdfPatientRevision(),
    headerRevisions: new PgPdfHeaderRevisions(),
    state: new PgInvoicePdfState(),
    runtime: { rendererRevision: RENDERER, objects: store.objects },
    clock: { now: () => new Date() },
    ids: systemUuidV7(),
    cipher: fieldCipherFromEnv({ ...MEDICAL_KEYS }),
    reads: new InvoicePdfReads(),
  });
}

describe("DownloadInvoicePdf D7 final wait on own scope (B6 / P1-2)", () => {
  it("answers 404 when own appointment is cancelled while paused before pass 2 invoiceVisible (read #7)", async () => {
    const p = await patientIn(h, C, C.branchD);
    const inv = await manualInvoice(h, C.admin.cookie, p, C.branchD);
    const aptId = await serviceAppointment(h, C, p, "09:00", "arrived");
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId: p,
      invoiceId: inv.id,
    });
    const plain = makePdfBytes(256);
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: inv.id,
      version: gen.version,
      revision: gen.revision,
      byteLength: plain.byteLength,
    });
    sealedByKey.set(
      seeded.storageKey,
      await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
    );
    const { access, paused, release } = pausedAccess(7);
    const since = new Date();
    const pending = buildDownload(access).open(
      {
        clinicId: C.clinicId,
        userId: C.doctor.userId,
        membershipId: C.doctor.memberId,
        permissions: ["view:invoices:own"],
        member: { all: false, branchIds: [C.branchD] },
      },
      inv.id,
      new AbortController().signal,
    );
    try {
      await waitFor(paused.promise, "pass 2 recheck read #7 (before final invoiceVisible)");
      await cancelAppointment(h.owner, C.clinicId, aptId);
    } finally {
      release.resolve();
    }
    await expect(pending).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    await clearInvoiceJobs(h.owner, C.clinicId, inv.id);
  });

  it("answers 403 forbidden when view:invoices:own is removed at pass 2 recheck read #8", async () => {
    const p = await patientIn(h, C, C.branchD);
    const inv = await manualInvoice(h, C.admin.cookie, p, C.branchD);
    const ownRole = await customRole(h, C.clinicId, ["view:invoices:own"]);
    const viewer = await memberOn(h, C.admin, ownRole, { allBranches: true });
    await insertDraftVisit(h.owner, C.clinicId, C.branchD, p, viewer.memberId);
    await invalidate.clinicChanged(C.clinicId);
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId: p,
      invoiceId: inv.id,
    });
    const plain = makePdfBytes(256);
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: inv.id,
      version: gen.version,
      revision: gen.revision,
      byteLength: plain.byteLength,
    });
    sealedByKey.set(
      seeded.storageKey,
      await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
    );
    const { access, paused, release } = pausedAccess(8);
    const since = new Date();
    const pending = buildDownload(access).open(
      {
        clinicId: C.clinicId,
        userId: viewer.userId,
        membershipId: viewer.memberId,
        permissions: ["view:invoices:own"],
        member: { all: true },
      },
      inv.id,
      new AbortController().signal,
    );
    try {
      await waitFor(paused.promise, "pass 2 recheck read #8 (after final invoiceVisible)");
      await deleteRolePermissions(h.owner, C.clinicId, ownRole);
    } finally {
      release.resolve();
    }
    const caught = await pending.catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ code: "forbidden", status: 403 });
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    await clearInvoiceJobs(h.owner, C.clinicId, inv.id);
  });
});
