import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDispatcherOutbox, type DispatcherOutbox } from "@eyadex/db";

import {
  cancelSyntheticActiveJobs,
  dispatcherUrl,
  owner,
  q,
  seedPurgeClinic,
  seedTerminalChains,
  snapshotClinicRows,
  survivingIds,
} from "./pdf-purge-fixtures.ts";
import { seedCleanupUpload } from "./pdf-cleanup-fixtures.ts";

let outbox: DispatcherOutbox;

beforeAll(() => {
  outbox = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await outbox.close();
});

const old = "clock_timestamp() - interval '10 days'";
const recent = "clock_timestamp() - interval '1 day'";

let activeVersion = 1_000_000;
const nextActiveVersion = (): number => {
  activeVersion += 1;
  return activeVersion;
};

function seedActiveJob(
  clinicId: string,
  invoiceId: string,
  status: "queued" | "running" | "retry_wait" | "ready",
  slot: number | null,
): string {
  const jobId = randomUUID();
  const version = nextActiveVersion();
  const slotSql = slot === null ? "NULL" : String(slot);
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,
      status,attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${version},'typst:1:1:1','queued',0,0,0,
      ${slot === null ? 4 : slot},clock_timestamp(),clock_timestamp());`);
  if (status === "running") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='running',attempt=1,fence=1,
        lease_token=${q(randomUUID())}::uuid,lease_until=clock_timestamp()+interval '30 seconds',
        deadline_at=clock_timestamp()+interval '60 seconds',clinic_slot=${slotSql}
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  } else if (status === "retry_wait") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='retry_wait',attempt=1,retry_count=1,fence=1,
        next_attempt_at=clock_timestamp()+interval '1 hour',error_code='store_unavailable',
        clinic_slot=${slotSql}
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  } else if (status === "ready") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='ready',attempt=1,fence=1,clinic_slot=NULL,
        ready_until=clock_timestamp()+interval '24 hours'
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  }
  owner(`SET LOCAL session_replication_role = replica;
    UPDATE invoice_pdf_jobs SET updated_at=${old}, created_at=${old}
    WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};`);
  return jobId;
}

describe("invoice PDF purge dependencies and protections (A10)", () => {
  it("removes the last reference before its job", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();

    // All four terminal statuses without children are removed.
    seedTerminalChains(clinicId, invoiceId, [
      { status: "failed", jobUpdatedAt: old, withUpload: false, withArtifact: false },
      { status: "cancelled", jobUpdatedAt: old, withUpload: false, withArtifact: false },
      { status: "superseded", jobUpdatedAt: old, withUpload: false, withArtifact: false },
      { status: "expired", jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ]);

    // Chain blocked only by a recent artifact.
    const artBlocked = seedTerminalChains(clinicId, invoiceId, [
      {
        status: "failed",
        jobUpdatedAt: old,
        uploadState: "deleted",
        uploadDeletedAt: old,
        uploadTerminalAt: old,
        artifactState: "deleted",
        artifactDeletedAt: recent,
      },
    ])[0]!;

    // Chain blocked only by a recent upload deletion.
    const upBlocked = seedTerminalChains(clinicId, invoiceId, [
      {
        status: "cancelled",
        jobUpdatedAt: old,
        uploadState: "deleted",
        uploadDeletedAt: recent,
        uploadTerminalAt: old,
        artifactState: "deleted",
        artifactDeletedAt: old,
      },
    ])[0]!;

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    const afterFirst = survivingIds(clinicId);
    expect(afterFirst.jobs.sort()).toEqual([artBlocked.jobId, upBlocked.jobId].sort());
    expect(afterFirst.uploads.sort()).toEqual([artBlocked.uploadId!, upBlocked.uploadId!].sort());
    expect(afterFirst.artifacts).toEqual([artBlocked.artifactId!]);

    // Age the last blockers; remaining child and parent vanish in that same call.
    owner(`SET LOCAL session_replication_role = replica;
      UPDATE invoice_pdf_artifacts SET deleted_at=${old}
      WHERE clinic_id=${q(clinicId)} AND id=${q(artBlocked.artifactId!)};
      UPDATE invoice_pdf_upload_attempts SET deleted_at=${old}
      WHERE clinic_id=${q(clinicId)} AND id=${q(upBlocked.uploadId!)};`);

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    expect(survivingIds(clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
  });

  it("repeating a drained purge changes nothing", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();
    const kept = seedTerminalChains(clinicId, invoiceId, [
      {
        status: "failed",
        jobUpdatedAt: old,
        uploadState: "deleted",
        uploadDeletedAt: recent,
        uploadTerminalAt: old,
        withArtifact: false,
      },
    ])[0]!;
    seedTerminalChains(clinicId, invoiceId, [
      { status: "expired", jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ]);

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    const snap1 = survivingIds(clinicId);
    expect(snap1).toEqual({ jobs: [kept.jobId], uploads: [kept.uploadId!], artifacts: [] });

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    expect(survivingIds(clinicId)).toEqual(snap1);
  });

  it("leaves protected evidence and referenced jobs", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();

    const allocated = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "allocated", writerStopped: false, withArtifact: false },
    ])[0]!;
    const unknownUnstamped = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "unknown", writerStopped: false, withArtifact: false },
    ])[0]!;
    const unknownStamped = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "unknown", writerStopped: true, withArtifact: false },
    ])[0]!;
    const uploaded = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "uploaded", writerStopped: true, withArtifact: false },
    ])[0]!;
    const publishedReady = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "published", artifactState: "ready" },
    ])[0]!;
    const publishedExpired = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "published", artifactState: "expired" },
    ])[0]!;
    const deletingPair = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleting", artifactState: "deleting" },
    ])[0]!;

    // Non-terminal old jobs stay; an old deleted upload on a non-terminal job goes while the job stays.
    const queuedJob = seedActiveJob(clinicId, invoiceId, "queued", 1);
    const runningJob = seedActiveJob(clinicId, invoiceId, "running", 2);
    const retryJob = seedActiveJob(clinicId, invoiceId, "retry_wait", 3);
    const readyJob = seedActiveJob(clinicId, invoiceId, "ready", null);
    const retryDeletedUpload = seedCleanupUpload(clinicId, retryJob, {
      state: "deleted",
      writerStopped: true,
      attempt: 1,
      fence: 1,
    });
    owner(`SET LOCAL session_replication_role = replica;
      UPDATE invoice_pdf_upload_attempts SET deleted_at=${old}, terminal_at=${old}
      WHERE clinic_id=${q(clinicId)} AND id=${q(retryDeletedUpload)};`);

    // Old terminal job with a deleted sibling beside an unstamped unknown: deleted sibling goes,
    // unknown and job stay unchanged.
    const mixedJob = seedTerminalChains(clinicId, invoiceId, [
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
    const mixedDeletedUpload = randomUUID();
    const mixedDeletedArt = randomUUID();
    const mixedKey = `clinic/${clinicId}/invoice-pdfs/${mixedJob.jobId}/${mixedDeletedUpload}`;
    owner(`SET LOCAL session_replication_role = replica;
      INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
        upload_deadline_at,writer_stopped_at,cleanup_due_at,deleted_at,terminal_at,created_at,updated_at)
      VALUES (${q(clinicId)},${q(mixedDeletedUpload)},${q(mixedJob.jobId)},2,2,'deleted',${q(mixedKey)},
        ${old},${old},NULL,${old},${old},${old},${old});
      INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,
        cipher_key_version,byte_length,published_at,expires_at,deleted_at)
      SELECT ${q(clinicId)},${q(mixedDeletedArt)},${q(mixedJob.jobId)},${q(mixedDeletedUpload)},
        'deleted',1,1024,t.pub,t.pub+interval '24 hours',${old}
      FROM (SELECT (${old}) AS pub) AS t;`);

    // Cleanup markers never decide eligibility: due and null markers on eligible jobs both go.
    seedTerminalChains(clinicId, invoiceId, [
      {
        status: "cancelled",
        jobUpdatedAt: old,
        cleanupDueAt: old,
        withUpload: false,
        withArtifact: false,
      },
      {
        status: "cancelled",
        jobUpdatedAt: old,
        cleanupDueAt: null,
        withUpload: false,
        withArtifact: false,
      },
    ]);

    const mixedBefore = snapshotClinicRows(clinicId, {
      jobs: [mixedJob.jobId],
      uploads: [mixedJob.uploadId!],
    });

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();

    expect(
      snapshotClinicRows(clinicId, {
        jobs: [mixedJob.jobId],
        uploads: [mixedJob.uploadId!],
      }),
    ).toEqual(mixedBefore);

    const left = survivingIds(clinicId);
    expect(left.jobs.sort()).toEqual(
      [
        allocated.jobId,
        unknownUnstamped.jobId,
        unknownStamped.jobId,
        uploaded.jobId,
        publishedReady.jobId,
        publishedExpired.jobId,
        deletingPair.jobId,
        queuedJob,
        runningJob,
        retryJob,
        readyJob,
        mixedJob.jobId,
      ].sort(),
    );
    expect(left.uploads.sort()).toEqual(
      [
        allocated.uploadId!,
        unknownUnstamped.uploadId!,
        unknownStamped.uploadId!,
        uploaded.uploadId!,
        publishedReady.uploadId!,
        publishedExpired.uploadId!,
        deletingPair.uploadId!,
        mixedJob.uploadId!,
      ].sort(),
    );
    expect(left.artifacts.sort()).toEqual(
      [publishedReady.artifactId!, publishedExpired.artifactId!, deletingPair.artifactId!].sort(),
    );
  });
});
