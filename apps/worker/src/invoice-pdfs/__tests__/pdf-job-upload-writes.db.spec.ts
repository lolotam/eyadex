import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { insertJob, readUploadRows, seedUploadRow, seedWorld } from "./pdf-job-fixtures.ts";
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
    expect(uploaded).toMatchObject({ state: "uploaded", terminal_at: null, deleted_at: null });
    expect({ ...uploaded, state: before.state, updated_at: before.updated_at }).toEqual(before);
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
    const kept = {
      ...unknown,
      state: before.state,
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
});
