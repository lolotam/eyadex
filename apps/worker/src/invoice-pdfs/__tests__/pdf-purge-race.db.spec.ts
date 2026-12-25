import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabase,
  createDispatcherOutbox,
  DatabaseError,
  type Database,
  type DispatcherOutbox,
} from "@eyadex/db";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
  cancelSyntheticActiveJobs,
  dispatcherUrl,
  owner,
  q,
  seedPurgeClinic,
  seedTerminalChains,
  snapshotClinicRows,
  survivingIds,
  urls,
  waitForBlockedByPid,
} from "./pdf-purge-fixtures.ts";
import { startInteractiveOwner } from "./pdf-lock-fixtures.ts";

let app: Database;
let outbox: DispatcherOutbox;
let cleanup: PgPdfCleanupStore;

const old = "clock_timestamp() - interval '10 days'";
const DELAYS = { recheckMs: 60_000, reconcileMs: 60_000 };

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  outbox = createDispatcherOutbox({
    url: dispatcherUrl(),
    maxConnections: 1,
    transactionTimeoutMs: 20_000,
  });
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await Promise.all([app.close(), outbox.close()]);
});

describe("invoice PDF purge and advanceUpload deadlock (A10)", () => {
  it("retries both sides of the artifact and upload deadlock", async () => {
    const clinic = seedPurgeClinic();
    const control = seedPurgeClinic();

    // Old due terminal job with an unstamped unknown attempt (attempt 1) and a deleted upload +
    // deleted artifact (attempt 2). Race on the deleted pair, not the unknown attempt.
    const chain = seedTerminalChains(clinic.clinicId, clinic.invoiceId, [
      {
        status: "failed",
        jobUpdatedAt: old,
        cleanupDueAt: old,
        uploadState: "unknown",
        writerStopped: false,
        withArtifact: false,
        attempt: 1,
        fence: 1,
      },
    ])[0]!;
    const deletedUploadId = randomUUID();
    const deletedArtifactId = randomUUID();
    const deletedKey = `clinic/${clinic.clinicId}/invoice-pdfs/${chain.jobId}/${deletedUploadId}`;
    owner(`SET LOCAL session_replication_role = replica;
      INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
        upload_deadline_at,writer_stopped_at,cleanup_due_at,deleted_at,terminal_at,created_at,updated_at)
      VALUES (${q(clinic.clinicId)},${q(deletedUploadId)},${q(chain.jobId)},2,2,'deleted',${q(deletedKey)},
        ${old},${old},NULL,${old},${old},${old},${old});
      INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,
        cipher_key_version,byte_length,published_at,expires_at,deleted_at)
      SELECT ${q(clinic.clinicId)},${q(deletedArtifactId)},${q(chain.jobId)},${q(deletedUploadId)},
        'deleted',1,1024,t.pub,t.pub+interval '24 hours',${old}
      FROM (SELECT (${old}) AS pub) AS t;`);

    // Control clinic row must stay untouched throughout.
    const controlChain = seedTerminalChains(control.clinicId, control.invoiceId, [
      { status: "cancelled", jobUpdatedAt: old },
    ])[0]!;

    // Confirm visit-pdf-job's source list includes the deleted attempt id.
    expect(await cleanup.jobUploads(clinic.clinicId, chain.jobId)).toEqual([
      chain.uploadId!,
      deletedUploadId,
    ]);

    const retainedBefore = snapshotClinicRows(clinic.clinicId, {
      jobs: [chain.jobId],
      uploads: [chain.uploadId!],
    });
    const controlBefore = snapshotClinicRows(control.clinicId, {
      jobs: [controlChain.jobId],
      uploads: [controlChain.uploadId!],
      artifacts: [controlChain.artifactId!],
    });

    const holder = startInteractiveOwner(
      `BEGIN; SELECT id FROM invoice_pdf_artifacts WHERE clinic_id=${q(clinic.clinicId)} AND id=${q(deletedArtifactId)} FOR UPDATE;`,
    );
    let purgePromise: Promise<unknown> | undefined;
    let stepPromise: Promise<unknown> | undefined;
    try {
      await holder.ready;
      const holderPid = Number(
        owner(`SELECT pid FROM pg_stat_activity WHERE application_name=${q(holder.appName)}`),
      );

      // Start the purge first and wait until it is blocked on the holder's artifact lock.
      purgePromise = outbox.purgeInvoicePdfEvidence(clinic.clinicId).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const purgePid = await waitForBlockedByPid("eyadex-dispatcher", holderPid);

      // Start advanceUpload on the deleted upload: it locks job and upload first, then queues
      // behind the purge on the artifact lock before releasing the holder.
      stepPromise = cleanup.advanceUpload(clinic.clinicId, deletedUploadId, DELAYS).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitForBlockedByPid("eyadex-app", purgePid);

      holder.send("ROLLBACK;\n\\q\n");
      await holder.done;

      const purgeOutcome = (await purgePromise) as
        { ok: true; value: undefined } | { ok: false; error: unknown };
      const stepOutcome = (await stepPromise) as
        { ok: true; value: { kind: string; reason?: string } } | { ok: false; error: unknown };

      expect(purgeOutcome.ok !== stepOutcome.ok).toBe(true);

      if (!purgeOutcome.ok) {
        expect(purgeOutcome.error).toBeInstanceOf(DatabaseError);
        expect((purgeOutcome.error as DatabaseError).code).toBe("40P01");
        expect(stepOutcome.ok).toBe(true);
        if (stepOutcome.ok) {
          expect(stepOutcome.value).toEqual({ kind: "left", reason: "final" });
        }
        const left = survivingIds(clinic.clinicId);
        expect(left.uploads).toContain(deletedUploadId);
        expect(left.artifacts).toContain(deletedArtifactId);
      } else {
        expect(purgeOutcome.value).toBeUndefined();
        expect(stepOutcome.ok).toBe(false);
        if (!stepOutcome.ok) {
          expect(stepOutcome.error).toBeInstanceOf(PdfCauseError);
          expect((stepOutcome.error as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
          const cause = (stepOutcome.error as PdfCauseError).cause;
          expect(cause).toBeInstanceOf(DatabaseError);
          expect((cause as DatabaseError).code).toBe("40P01");
        }
        const left = survivingIds(clinic.clinicId);
        expect(left.uploads).not.toContain(deletedUploadId);
        expect(left.artifacts).not.toContain(deletedArtifactId);
      }

      // Repeat both operations in fresh transactions.
      await expect(outbox.purgeInvoicePdfEvidence(clinic.clinicId)).resolves.toBeUndefined();
      await expect(
        cleanup.advanceUpload(clinic.clinicId, deletedUploadId, DELAYS),
      ).resolves.toEqual({ kind: "left", reason: "missing" });
      expect(survivingIds(clinic.clinicId)).toEqual({
        jobs: [chain.jobId],
        uploads: [chain.uploadId!],
        artifacts: [],
      });
      expect(
        snapshotClinicRows(clinic.clinicId, {
          jobs: [chain.jobId],
          uploads: [chain.uploadId!],
        }),
      ).toEqual(retainedBefore);
      expect(
        snapshotClinicRows(control.clinicId, {
          jobs: [controlChain.jobId],
          uploads: [controlChain.uploadId!],
          artifacts: [controlChain.artifactId!],
        }),
      ).toEqual(controlBefore);
      expect(survivingIds(control.clinicId)).toEqual({
        jobs: [controlChain.jobId],
        uploads: [controlChain.uploadId!],
        artifacts: [controlChain.artifactId!],
      });
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      await purgePromise?.catch(() => undefined);
      await stepPromise?.catch(() => undefined);
    }
  });
});
