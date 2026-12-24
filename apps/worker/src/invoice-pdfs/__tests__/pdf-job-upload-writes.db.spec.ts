import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  insertJob,
  owner,
  q,
  readUploadRows,
  seedUploadRow,
  seedWorld,
} from "./pdf-job-fixtures.ts";
import {
  APPLIED,
  LOST,
  OWN,
  createUploadLedger,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";

const { ledger, claim, close } = createUploadLedger();

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

describe("PDF upload state writes", () => {
  it("moves allocated to uploaded, repeats as own_success and refuses unknown", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    const before = readUploadRows(world.clinicId, jobId)[0]!;
    await expect(ledger.markUploaded(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const uploaded = readUploadRows(world.clinicId, jobId)[0]!;
    expect(uploaded).toMatchObject({
      state: "uploaded",
      cleanup_due_at: null,
      terminal_at: null,
      deleted_at: null,
    });
    expect(uploaded.writer_stopped_at).not.toBeNull();
    expect({
      ...uploaded,
      state: before.state,
      writer_stopped_at: null,
      updated_at: before.updated_at,
    }).toEqual(before);
    await expect(ledger.markUploaded(fenceOf(lease), uploadId)).resolves.toEqual(OWN);
    await expect(ledger.markUnknown(fenceOf(lease), uploadId)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(uploaded);
  });

  it("marks an allocation unknown once and refuses a stale attempt or fence", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    const before = readUploadRows(world.clinicId, jobId)[0]!;
    // While the row is still `allocated`, only the fence columns can refuse the write.
    for (const stale of [
      { ...fenceOf(lease), attempt: lease.attempt + 1 },
      { ...fenceOf(lease), fence: lease.fence + 1n },
    ]) {
      await expect(ledger.markUploaded(stale, uploadId)).resolves.toEqual(LOST);
      await expect(ledger.markUnknown(stale, uploadId)).resolves.toEqual(LOST);
    }
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(before);
    await expect(ledger.markUnknown(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const unknown = readUploadRows(world.clinicId, jobId)[0]!;
    expect(unknown).toMatchObject({ state: "unknown", writer_stopped_at: null, deleted_at: null });
    expect(unknown.terminal_at).not.toBeNull();
    expect(unknown.cleanup_due_at).not.toBeNull();
    const kept = {
      ...unknown,
      state: before.state,
      cleanup_due_at: null,
      terminal_at: null,
      updated_at: before.updated_at,
    };
    expect(kept).toEqual(before);
    await expect(ledger.markUnknown(fenceOf(lease), uploadId)).resolves.toEqual(OWN);
    await expect(ledger.markUploaded(fenceOf(lease), uploadId)).resolves.toEqual(LOST);
    const stale = { ...fenceOf(lease), fence: lease.fence + 1n };
    await expect(ledger.markUploaded(stale, uploadId)).resolves.toEqual({ kind: "lost_lease" });
    await expect(ledger.markUnknown(stale, uploadId)).resolves.toEqual({ kind: "lost_lease" });
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(unknown);
  });

  it("marks an unsent allocation unknown with both writer_stopped_at and cleanup_due_at", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    const before = readUploadRows(world.clinicId, jobId)[0]!;
    for (const stale of [
      { ...fenceOf(lease), attempt: lease.attempt + 1 },
      { ...fenceOf(lease), fence: lease.fence + 1n },
    ]) {
      await expect(ledger.markUnsent(stale, uploadId)).resolves.toEqual(LOST);
    }
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(before);

    await expect(ledger.markUnsent(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const unsent = readUploadRows(world.clinicId, jobId)[0]!;
    expect(unsent).toMatchObject({ state: "unknown", deleted_at: null });
    expect(unsent.writer_stopped_at).not.toBeNull();
    expect(unsent.cleanup_due_at).not.toBeNull();
    expect(unsent.terminal_at).not.toBeNull();
    await expect(ledger.markUnsent(fenceOf(lease), uploadId)).resolves.toEqual(OWN);

    const uploadedJobId = insertJob(world);
    const uploadedLease = await claim(world, uploadedJobId);
    const uploadedId = seedUploadRow(world.clinicId, uploadedJobId, { state: "uploaded" });
    await expect(ledger.markUnsent(fenceOf(uploadedLease), uploadedId)).resolves.toEqual(LOST);
  });

  it("keeps evidence writes working after the job was superseded", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    owner(`UPDATE invoice_pdf_jobs SET status='superseded',clinic_slot=NULL,fence=fence+1,
      lease_token=NULL,lease_until=NULL,deadline_at=NULL,cleanup_due_at=clock_timestamp(),
      error_code='superseded' WHERE clinic_id=${q(world.clinicId)} AND id=${q(jobId)}`);
    await expect(ledger.markUploaded(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const row = readUploadRows(world.clinicId, jobId)[0]!;
    expect(row.state).toBe("uploaded");
    expect(row.writer_stopped_at).not.toBeNull();
    expect(row.cleanup_due_at).toBeNull();

    const unsentJobId = insertJob(world);
    const unsentLease = await claim(world, unsentJobId);
    const unsentUploadId = seedUploadRow(world.clinicId, unsentJobId);
    owner(`UPDATE invoice_pdf_jobs SET status='superseded',clinic_slot=NULL,fence=fence+1,
      lease_token=NULL,lease_until=NULL,deadline_at=NULL,cleanup_due_at=clock_timestamp(),
      error_code='superseded' WHERE clinic_id=${q(world.clinicId)} AND id=${q(unsentJobId)}`);
    await expect(ledger.markUnsent(fenceOf(unsentLease), unsentUploadId)).resolves.toEqual(APPLIED);
    const unsentRow = readUploadRows(world.clinicId, unsentJobId)[0]!;
    expect(unsentRow.state).toBe("unknown");
    expect(unsentRow.writer_stopped_at).not.toBeNull();
    expect(unsentRow.cleanup_due_at).not.toBeNull();
  });

  it("refuses markUnknown as lost_lease after markUnsent and preserves the stamped row", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    await expect(ledger.markUnsent(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const unsent = readUploadRows(world.clinicId, jobId)[0]!;
    expect(unsent.state).toBe("unknown");
    expect(unsent.writer_stopped_at).not.toBeNull();
    expect(unsent.cleanup_due_at).not.toBeNull();

    await expect(ledger.markUnknown(fenceOf(lease), uploadId)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(unsent);
  });

  it("refuses markUnsent as lost_lease after markUnknown and preserves the unstamped row", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    await expect(ledger.markUnknown(fenceOf(lease), uploadId)).resolves.toEqual(APPLIED);
    const unknown = readUploadRows(world.clinicId, jobId)[0]!;
    expect(unknown.state).toBe("unknown");
    expect(unknown.writer_stopped_at).toBeNull();
    expect(unknown.cleanup_due_at).not.toBeNull();

    await expect(ledger.markUnsent(fenceOf(lease), uploadId)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)[0]).toEqual(unknown);
  });

  it("confirms markUploaded only when writer_stopped_at is set on the uploaded row", async () => {
    const world = seedWorld();
    const unstampedJobId = insertJob(world);
    const unstampedLease = await claim(world, unstampedJobId);
    const unstampedId = seedUploadRow(world.clinicId, unstampedJobId, { state: "uploaded" });
    const unstampedBefore = readUploadRows(world.clinicId, unstampedJobId)[0]!;
    expect(unstampedBefore.writer_stopped_at).toBeNull();

    await expect(ledger.markUploaded(fenceOf(unstampedLease), unstampedId)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, unstampedJobId)[0]).toEqual(unstampedBefore);

    const stampedJobId = insertJob(world);
    const stampedLease = await claim(world, stampedJobId);
    const stampedId = seedUploadRow(world.clinicId, stampedJobId, { state: "uploaded" });
    owner(`UPDATE invoice_pdf_upload_attempts SET writer_stopped_at=clock_timestamp()
      WHERE clinic_id=${q(world.clinicId)} AND id=${q(stampedId)}`);
    const stampedBefore = readUploadRows(world.clinicId, stampedJobId)[0]!;
    expect(stampedBefore.writer_stopped_at).not.toBeNull();

    await expect(ledger.markUploaded(fenceOf(stampedLease), stampedId)).resolves.toEqual(OWN);
    expect(readUploadRows(world.clinicId, stampedJobId)[0]).toEqual(stampedBefore);
  });
});
