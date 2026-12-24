import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  holdJobLock,
  insertJob,
  owner,
  q,
  readJob,
  readUploadRows,
  retryWaitJob,
  seedUploadRow,
  seedWorld,
  setLeaseWindow,
} from "./pdf-job-fixtures.ts";
import { readArtifactRows, seedArtifactRow } from "./pdf-job-artifact-fixtures.ts";
import { admittedCount } from "./pdf-publish-fixtures.ts";
import {
  APPLIED,
  LOST,
  OWN,
  createUploadLedger,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";
import { clearSupersedeWriteBlock, installSupersedeWriteBlock } from "./pdf-lock-fixtures.ts";

const { store, claim, close } = createUploadLedger();

beforeEach(() => {
  clearSupersedeWriteBlock();
  resetUploadWorld();
});

afterAll(async () => {
  clearSupersedeWriteBlock();
  resetUploadWorld();
  await close();
});

describe("PDF fenced supersession", () => {
  it("supersedes a live job, releases slot and capacity, and preserves upload evidence", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const artifactId = seedArtifactRow(world.clinicId, jobId, uploadId);
    const uploadsBefore = readUploadRows(world.clinicId, jobId);
    const artifactsBefore = readArtifactRows(world.clinicId, jobId);
    const beforeCapacity = Number(admittedCount());

    await expect(store.supersede(fenceOf(lease))).resolves.toEqual(APPLIED);

    const row = readJob(world.clinicId, jobId);
    expect(row).toMatchObject({
      status: "superseded",
      error_code: "superseded",
      attempt: lease.attempt,
      retry_count: 0,
      fence: String(lease.fence + 1n),
      lease_token: null,
      lease_until: null,
      deadline_at: null,
      next_attempt_at: null,
      clinic_slot: null,
    });
    expect(row.cleanup_due_at).not.toBeNull();
    expect(
      owner(`SELECT ready_until FROM invoice_pdf_jobs
      WHERE clinic_id=${q(world.clinicId)} AND id=${q(jobId)}`),
    ).toBe("");
    expect(Number(admittedCount())).toBe(beforeCapacity - 1);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(uploadsBefore);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual(artifactsBefore);
    expect(artifactId).toBeTruthy();

    await expect(store.supersede(fenceOf(lease))).resolves.toEqual(OWN);
    expect(readJob(world.clinicId, jobId)).toEqual(row);
    expect(Number(admittedCount())).toBe(beforeCapacity - 1);
  });

  it("refuses stale attempt, stale fence, stale token, other clinic, expired lease and non-running job", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    await store.recordFailure(fenceOf(first), "store_unavailable");
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    const before = readJob(world.clinicId, jobId);

    for (const stale of [
      { ...fenceOf(second), attempt: first.attempt },
      { ...fenceOf(second), fence: first.fence },
      { ...fenceOf(second), leaseToken: first.leaseToken },
      { ...fenceOf(second), leaseToken: randomUUID() },
      { ...fenceOf(second), clinicId: world.otherClinicId },
    ]) {
      await expect(store.supersede(stale)).resolves.toEqual(LOST);
      expect(readJob(world.clinicId, jobId)).toEqual(before);
    }

    setLeaseWindow(world.clinicId, jobId, -1, 30);
    const expired = readJob(world.clinicId, jobId);
    await expect(store.supersede(fenceOf(second))).resolves.toEqual(LOST);
    expect(readJob(world.clinicId, jobId)).toEqual(expired);

    const queuedId = insertJob(world);
    const queuedBefore = readJob(world.clinicId, queuedId);
    await expect(
      store.supersede({
        clinicId: world.clinicId,
        jobId: queuedId,
        attempt: 1,
        fence: 1n,
        leaseToken: randomUUID(),
      }),
    ).resolves.toEqual(LOST);
    expect(readJob(world.clinicId, queuedId)).toEqual(queuedBefore);
  });

  it("does not allow an old fence to retire a newer attempt", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    await store.recordFailure(fenceOf(first), "store_unavailable");
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    const before = readJob(world.clinicId, jobId);

    await expect(store.supersede(fenceOf(first))).resolves.toEqual(LOST);
    expect(readJob(world.clinicId, jobId)).toEqual(before);
    expect(before).toMatchObject({
      status: "running",
      attempt: second.attempt,
      fence: String(second.fence),
    });
  });

  it("rechecks lease expiry after waiting on a held job lock", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    setLeaseWindow(world.clinicId, jobId, 1, 1);
    const before = readJob(world.clinicId, jobId);
    const hold = holdJobLock(world.clinicId, jobId, 3);
    await hold.ready;
    try {
      await expect(store.supersede(fenceOf(lease))).resolves.toEqual(LOST);
      expect(readJob(world.clinicId, jobId)).toEqual({
        ...before,
        lease_until: readJob(world.clinicId, jobId).lease_until,
        deadline_at: readJob(world.clinicId, jobId).deadline_at,
      });
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      hold.stop();
      await hold.done.catch(() => undefined);
    }
  });

  it("returns lost_lease and preserves the row on a forced zero-row update", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const before = readJob(world.clinicId, jobId);
    installSupersedeWriteBlock();
    try {
      await expect(store.supersede(fenceOf(lease))).resolves.toEqual(LOST);
      expect(readJob(world.clinicId, jobId)).toEqual(before);
    } finally {
      clearSupersedeWriteBlock();
    }
  });

  it("does not answer own_success for wrong attempt/fence or cancelled/failed rows", async () => {
    const world = seedWorld();
    const supersededId = insertJob(world);
    const supersededLease = await claim(world, supersededId);
    await expect(store.supersede(fenceOf(supersededLease))).resolves.toEqual(APPLIED);
    await expect(
      store.supersede({ ...fenceOf(supersededLease), attempt: supersededLease.attempt + 1 }),
    ).resolves.toEqual(LOST);
    await expect(
      store.supersede({ ...fenceOf(supersededLease), fence: supersededLease.fence + 1n }),
    ).resolves.toEqual(LOST);

    for (const code of ["cancelled", "invalid_model"] as const) {
      const id = insertJob(world);
      const lease = await claim(world, id);
      await expect(store.recordFailure(fenceOf(lease), code)).resolves.toEqual(APPLIED);
      await expect(store.supersede(fenceOf(lease))).resolves.toEqual(LOST);
    }
  });
});
