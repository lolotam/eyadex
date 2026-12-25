import { randomUUID } from "node:crypto";

import { createDatabase, sql, type Database } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgInvoicePdfState } from "../persistence/pg-invoice-pdf-state.ts";
import { clearInvoiceJobs, seedCompleteBundle, seedJob } from "./invoice-pdf-status-fixtures.ts";

// P4: direct RLS isolation of PgInvoicePdfState.read and runtime-role denials.
// Mixed child ids (a job of clinic B with an artifact or upload naming clinic A) are rejected by the
// composite foreign keys in 0077_invoice_pdf_ledger.sql and cannot be seeded.
const SHARED_INVOICE_ID = randomUUID();
const FOREIGN_ONLY_INVOICE_ID = randomUUID();
const REVISION = "test-v1:1:1:1";

let owner: Sql;
let db: Database;
let sharedBundleJobId: string;
let foreignFailedJobId: string;
let clinicA: { clinicId: string; branchId: string; patientId: string };
let clinicB: { clinicId: string; branchId: string; patientId: string };
const reader = new PgInvoicePdfState();

async function seedClinicWithInvoice(invoiceId: string) {
  const clinicId = randomUUID();
  const branchId = randomUUID();
  const patientId = randomUUID();
  await owner`INSERT INTO clinics (id, slug, name_ar, name_en, specialty, default_language, timezone,
      status, expires_at, max_users, max_branches, created_at, updated_at)
    VALUES (${clinicId}, ${`p5a-iso-${clinicId.slice(0, 8)}`}, 'عيادة', 'Clinic', 'general', 'ar',
      'UTC', 'active', clock_timestamp() + interval '1 day', 10, 10, clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO branches (clinic_id, id, name_ar, name_en, is_active, created_at, updated_at)
    VALUES (${clinicId}, ${branchId}, 'فرع', 'Branch', true, clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO patients (clinic_id, id, file_number, full_name, phone, birth_date, gender,
      registration_branch_id, status, created_at, updated_at)
    VALUES (${clinicId}, ${patientId}, '1', 'مراجع تجريبي', '+96500000000', '2000-01-01', 'male',
      ${branchId}, 'active', clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO invoices (clinic_id, id, branch_id, patient_id, year, number_seq, number,
      status, source, issued_at, currency, currency_exponent, subtotal_minor, discount_minor,
      tax_rate_bp, tax_minor, total_minor, created_by, created_at, updated_at)
    VALUES (${clinicId}, ${invoiceId}, ${branchId}, ${patientId}, 2026, 1, 'SYN-1', 'issued',
      'manual', clock_timestamp(), 'KWD', 3, 0, 0, 0, 0, 0, ${clinicId}, clock_timestamp(), clock_timestamp())`;
  return { clinicId, branchId, patientId };
}

beforeAll(async () => {
  owner = postgres(process.env["EYADEX_TEST_OWNER_URL"]!, { max: 2, onnotice: () => undefined });
  db = createDatabase({
    url: process.env["EYADEX_TEST_APP_URL"]!,
    role: "eyadex_app",
    ids: systemUuidV7(),
  });
  clinicA = await seedClinicWithInvoice(SHARED_INVOICE_ID);
  clinicB = await seedClinicWithInvoice(SHARED_INVOICE_ID);
  await owner`INSERT INTO invoices (clinic_id, id, branch_id, patient_id, year, number_seq, number,
      status, source, issued_at, currency, currency_exponent, subtotal_minor, discount_minor,
      tax_rate_bp, tax_minor, total_minor, created_by, created_at, updated_at)
    VALUES (${clinicB.clinicId}, ${FOREIGN_ONLY_INVOICE_ID}, ${clinicB.branchId}, ${clinicB.patientId},
      2026, 2, 'SYN-2', 'issued', 'manual', clock_timestamp(), 'KWD', 3, 0, 0, 0, 0, 0,
      ${clinicB.clinicId}, clock_timestamp(), clock_timestamp())`;

  sharedBundleJobId = (
    await seedCompleteBundle(owner, {
      clinicId: clinicB.clinicId,
      invoiceId: SHARED_INVOICE_ID,
      version: 1,
      revision: REVISION,
    })
  ).jobId;
  foreignFailedJobId = await seedJob(owner, {
    clinicId: clinicB.clinicId,
    invoiceId: FOREIGN_ONLY_INVOICE_ID,
    version: 1,
    revision: REVISION,
    status: "failed",
  });
});

afterAll(async () => {
  await clearInvoiceJobs(owner, clinicA.clinicId, SHARED_INVOICE_ID);
  await clearInvoiceJobs(owner, clinicB.clinicId, SHARED_INVOICE_ID);
  await clearInvoiceJobs(owner, clinicB.clinicId, FOREIGN_ONLY_INVOICE_ID);
  await db?.close();
  await owner?.end();
});

describe("PgInvoicePdfState isolation (P4)", () => {
  it("never exposes clinic B live or terminal rows to clinic A for the same or foreign invoice id", async () => {
    const shared = await db.withTenant(clinicA.clinicId, (tx) =>
      reader.read(tx, {
        clinicId: clinicA.clinicId,
        invoiceId: SHARED_INVOICE_ID,
        version: 1,
        revision: REVISION,
      }),
    );
    expect(shared).toEqual({ live: null, terminal: null, evidence: null });

    const foreign = await db.withTenant(clinicA.clinicId, (tx) =>
      reader.read(tx, {
        clinicId: clinicA.clinicId,
        invoiceId: FOREIGN_ONLY_INVOICE_ID,
        version: 1,
        revision: REVISION,
      }),
    );
    expect(foreign).toEqual({ live: null, terminal: null, evidence: null });
  });

  it("returns clinic B's own ready bundle and failed terminal row as a positive control", async () => {
    const sharedB = await db.withTenant(clinicB.clinicId, (tx) =>
      reader.read(tx, {
        clinicId: clinicB.clinicId,
        invoiceId: SHARED_INVOICE_ID,
        version: 1,
        revision: REVISION,
      }),
    );
    expect(sharedB).toEqual({
      live: { jobId: sharedBundleJobId, status: "ready" },
      terminal: null,
      evidence: {
        artifactReady: true,
        uploadPublished: true,
        attemptMatches: true,
        fenceMatches: true,
        writerStopped: true,
        keyDeterministic: true,
        keyVersionPositive: true,
        byteLengthInRange: true,
        expiryMirrored: true,
        expiryFuture: true,
        jobQuiescent: true,
      },
    });

    const failedB = await db.withTenant(clinicB.clinicId, (tx) =>
      reader.read(tx, {
        clinicId: clinicB.clinicId,
        invoiceId: FOREIGN_ONLY_INVOICE_ID,
        version: 1,
        revision: REVISION,
      }),
    );
    expect(failedB).toEqual({
      live: null,
      terminal: { jobId: foreignFailedJobId, status: "failed" },
      evidence: null,
    });
  });

  it("changes zero rows on a foreign update under clinic A context", async () => {
    const updated = await db.withTenant(clinicA.clinicId, (tx) =>
      tx.execute(
        sql`UPDATE invoice_pdf_jobs SET status = 'cancelled', clinic_slot = NULL,
            lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
            ready_until = NULL, error_code = 'cancelled'
            WHERE clinic_id = ${clinicB.clinicId} AND invoice_id = ${SHARED_INVOICE_ID}
            RETURNING id`,
      ),
    );
    expect(updated).toEqual([]);
  });

  it("returns zero rows for all three ledger tables when app.clinic_id is empty", async () => {
    const appSql = postgres(process.env["EYADEX_TEST_APP_URL"]!, { max: 1 });
    try {
      await appSql.begin(async (tx) => {
        await tx`SELECT set_config('app.clinic_id', '', true)`;
        for (const table of [
          "invoice_pdf_jobs",
          "invoice_pdf_upload_attempts",
          "invoice_pdf_artifacts",
        ]) {
          const rows = await tx.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
          expect(rows[0]?.["n"]).toBe(0);
        }
      });
    } finally {
      await appSql.end();
    }
  });

  it.each([
    ["eyadex_platform", "EYADEX_TEST_PLATFORM_URL"],
    ["eyadex_auth", "EYADEX_TEST_AUTH_URL"],
    ["eyadex_dispatcher", "EYADEX_TEST_DISPATCHER_URL"],
  ] as const)("denies SELECT on all three ledger tables to %s", async (_role, envName) => {
    const roleSql = postgres(process.env[envName]!, { max: 1 });
    try {
      for (const table of [
        "invoice_pdf_jobs",
        "invoice_pdf_upload_attempts",
        "invoice_pdf_artifacts",
      ]) {
        await expect(
          roleSql.begin(async (tx) => {
            await tx`SELECT set_config('app.clinic_id', ${clinicB.clinicId}, true)`;
            return tx.unsafe(`SELECT 1 FROM ${table} LIMIT 1`);
          }),
        ).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await roleSql.end();
    }
  });
});
