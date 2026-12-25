import type { Database } from "@eyadex/db";
import type { TransactionSql } from "postgres";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { pdfBundleStillLive } from "../persistence/pg-invoice-pdf-bundle.ts";
import { PgInvoicePdfState } from "../persistence/pg-invoice-pdf-state.ts";
import type { PdfCandidate } from "../ports/invoice-pdf-state.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import { setMembershipStatus } from "./invoice-pdf-download-access-seeds.ts";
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
import {
  bumpInvoiceVersion,
  expireJobBundle,
  setArtifactState,
  setInvoiceNumber,
  supersedeJob,
} from "./invoice-pdf-download-seeds.ts";
import { openAsyncOwner, waitForBlockedByPid } from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// Guards 6b, 7, 8 (DB): pdfBundleStillLive edge cases and revocation beating 412/409/503.
const REDIS_URL = redisDbUrl(11);
const RENDERER = "c2-r6-db-v1";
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

describe("Guards 6b, 7, 8 (DB): pdfBundleStillLive and revocation beating provisional refusals", () => {
  let h: Harness;
  let C: FinanceClinic;
  let invalidate: AuthorizationInvalidator;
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
    h = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    db = h.app.get<Database>(DATABASE);
    invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, invalidate);
    await setPrefixes(h, C);
    patientId = await patientIn(h, C, C.branchD);
    invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
  });

  beforeEach(async () => {
    store.calls.length = 0;
    sealedByKey.clear();
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  });

  afterAll(() => closeHarness(h));

  async function seedCandidate(): Promise<PdfCandidate> {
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
    const { bundle } = await db.withTenant(C.clinicId, (tx) =>
      new PgInvoicePdfState().readBundle(tx, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        ...gen,
      }),
    );
    return {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...gen,
      ...bundle!,
      patientId,
      branchId: C.branchD,
      number: invoice.number,
      status: "issued",
    };
  }

  it("6b/7: pdfBundleStillLive checks artifact expires_at equality and both ready states", async () => {
    const c1 = await seedCandidate();
    expect(await db.withTenant(C.clinicId, (tx) => pdfBundleStillLive(tx, c1))).toBe(true);

    // Shift ONLY artifact published_at/expires_at (+1s) -> job ready_until matches, artifact expires_at differs.
    await h.owner`UPDATE invoice_pdf_artifacts
      SET published_at = published_at + interval '1 second', expires_at = expires_at + interval '1 second'
      WHERE clinic_id = ${C.clinicId} AND id = ${c1.artifactId}`;
    expect(await db.withTenant(C.clinicId, (tx) => pdfBundleStillLive(tx, c1))).toBe(false);

    // Job status not ready (superseded) -> false.
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const c2 = await seedCandidate();
    await supersedeJob(h.owner, C.clinicId, c2.jobId);
    expect(await db.withTenant(C.clinicId, (tx) => pdfBundleStillLive(tx, c2))).toBe(false);

    // Artifact state not ready (expired) -> false.
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const c3 = await seedCandidate();
    await setArtifactState(h.owner, C.clinicId, c3.artifactId, "expired");
    expect(await db.withTenant(C.clinicId, (tx) => pdfBundleStillLive(tx, c3))).toBe(false);
  });

  it.each([
    [
      "412 version_conflict",
      "invoices",
      async (tx: TransactionSql, _c: PdfCandidate) => {
        await tx.unsafe(
          "UPDATE invoices SET version = version + 1 WHERE clinic_id = $1 AND id = $2",
          [C.clinicId, invoice.id],
        );
      },
      async (): Promise<void> => {
        await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, -1);
      },
    ],
    [
      "409 pdf_request_required",
      "invoice_pdf_jobs",
      async (tx: TransactionSql, c: PdfCandidate) => {
        await expireJobBundle(tx, c);
      },
      async (): Promise<void> => undefined,
    ],
    [
      "503 pdf_render_failed",
      "invoices",
      async (tx: TransactionSql, _c: PdfCandidate) => {
        await tx.unsafe("UPDATE invoices SET number = $3 WHERE clinic_id = $1 AND id = $2", [
          C.clinicId,
          invoice.id,
          "SLMD-2026-999998",
        ]);
      },
      async (): Promise<void> => {
        await setInvoiceNumber(h.owner, C.clinicId, invoice.id, invoice.number);
      },
    ],
  ] as const)(
    "8 (DB): membership revocation during pass 2 lock wait beats %s",
    async (_label, lockTable, mutateOnBlocker, restore) => {
      const c = await seedCandidate();
      const roleId = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
      const viewer = await memberOn(h, C.admin, roleId, { allBranches: true });
      await invalidate.clinicChanged(C.clinicId);
      const blocker = openAsyncOwner();
      const probe = openAsyncOwner();
      const release = createDeferred<void>();
      const locked = createDeferred<number>();
      const since = new Date();
      let blockingTx: Promise<void> | undefined;
      try {
        blockingTx = blocker.begin(async (tx) => {
          const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (lockTable === "invoices") {
            await tx`SELECT id FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoice.id} FOR UPDATE`;
          } else {
            await tx`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${c.jobId} FOR UPDATE`;
          }
          locked.resolve(p!.pid);
          await release.promise;
          await mutateOnBlocker(tx, c);
        });
        const blockerPid = await locked.promise;
        const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: viewer.cookie });
        await waitForBlockedByPid(probe, blockerPid, 5_000);
        await setMembershipStatus(h.owner, C.clinicId, viewer.memberId, "deactivated");
        release.resolve();
        await blockingTx;
        expectRefusalNoDocument(await pending, 401, "account_disabled");
        expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
      } finally {
        release.resolve();
        await blockingTx?.catch(() => undefined);
        await restore();
        await blocker.end({ timeout: 2 });
        await probe.end({ timeout: 2 });
      }
    },
  );

  it("8 (DB): active viewer gets 409 pdf_request_required when job expires during pass 2 lock wait", async () => {
    const c = await seedCandidate();
    const roleId = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const viewer = await memberOn(h, C.admin, roleId, { allBranches: true });
    await invalidate.clinicChanged(C.clinicId);
    const blocker = openAsyncOwner();
    const probe = openAsyncOwner();
    const release = createDeferred<void>();
    const locked = createDeferred<number>();
    const since = new Date();
    let blockingTx: Promise<void> | undefined;
    try {
      blockingTx = blocker.begin(async (tx) => {
        const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${C.clinicId} AND id = ${c.jobId} FOR UPDATE`;
        // The lock is reported before the expiry is written, as in the cases above: a failure of the
        // helper then rejects this transaction and fails the case at once, instead of a wait that never ends.
        locked.resolve(p!.pid);
        await release.promise;
        await expireJobBundle(tx, c);
      });
      const blockerPid = await locked.promise;
      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: viewer.cookie });
      await waitForBlockedByPid(probe, blockerPid, 5_000);
      release.resolve();
      await blockingTx;
      expectRefusalNoDocument(await pending, 409, "pdf_request_required");
      // Pass 1 ran under MVCC while the expiry was uncommitted, so the object was fetched once before pass 2 blocked.
      expect(store.calls).toHaveLength(1);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      release.resolve();
      await blockingTx?.catch(() => undefined);
      await blocker.end({ timeout: 2 });
      await probe.end({ timeout: 2 });
    }
    // Positive control / slot freed: a fresh ready bundle downloads with 200 on the same app.
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    await seedCandidate();
    const ok = await downloadGet(h, downloadUrl(invoice.id), { cookie: viewer.cookie });
    expect(ok.statusCode).toBe(200);
  });
});
