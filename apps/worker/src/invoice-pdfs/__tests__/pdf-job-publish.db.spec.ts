import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FieldCipher } from "@eyadex/secrets";

import {
  readJob,
  readUploadRows,
  retryWaitJob,
  seedUploadRow,
  setLeaseWindow,
} from "./pdf-job-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  seedPublishWorld,
  sourcesOf,
} from "./pdf-publish-fixtures.ts";
import {
  readArtifactRows,
  readVisibleArtifacts,
  readyUntilMirrorsExpiry,
  seedArtifactRow,
} from "./pdf-job-artifact-fixtures.ts";
import {
  APPLIED,
  LOST,
  OWN,
  createUploadLedger,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";

const { app, ledger, store, claim, close } = createUploadLedger();

const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

describe("PDF artifact publication", () => {
  it("publishes a live job with an uploaded attempt into one ready artifact", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const before = readUploadRows(world.clinicId, jobId)[0]!;
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);

    const artifacts = readArtifactRows(world.clinicId, jobId);
    expect(artifacts).toHaveLength(1);
    const [artifact] = artifacts;
    expect(artifact).toMatchObject({
      job_id: jobId,
      upload_id: uploadId,
      state: "ready",
      cipher_key_version: cipher.writeVersion,
      byte_length: String(publication.plainLength),
      deleted_at: null,
    });
    expect(
      new Date(artifact!.expires_at).getTime() - new Date(artifact!.published_at).getTime(),
    ).toBe(86_400_000);
    expect(readyUntilMirrorsExpiry(world.clinicId, jobId)).toBe(true);
    expect(readJob(world.clinicId, jobId)).toEqual({
      status: "ready",
      attempt: 1,
      retry_count: 0,
      fence: "1",
      lease_token: null,
      lease_until: null,
      deadline_at: null,
      next_attempt_at: null,
      clinic_slot: null,
      cleanup_due_at: null,
      error_code: null,
    });

    const [published] = readUploadRows(world.clinicId, jobId);
    expect(published).toMatchObject({
      state: "published",
      writer_stopped_at: null,
      cleanup_due_at: null,
      deleted_at: null,
    });
    expect(published!.terminal_at).not.toBeNull();
    expect({
      ...published,
      state: before.state,
      terminal_at: null,
      updated_at: before.updated_at,
    }).toEqual(before);
  });

  it("refuses a second publication and answers own_success for its own repeat", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);
    const persisted = {
      artifacts: readArtifactRows(world.clinicId, jobId),
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    expect(persisted.artifacts).toHaveLength(1);

    const stale = { ...publishJobOf(lease), fence: lease.fence + 1n };
    await expect(ledger.publish(stale, uploadId, publication, sourcesOf(world))).resolves.toEqual(
      LOST,
    );
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(OWN);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual(persisted.artifacts);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
  });

  it("refuses a repeat that names another upload or carries another payload", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);
    const persisted = {
      artifacts: readArtifactRows(world.clinicId, jobId),
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    const rotated = new FieldCipher(new Map([[4, randomBytes(32)]]), 4);

    await expect(
      ledger.publish(publishJobOf(lease), randomUUID(), publication, sourcesOf(world)),
    ).resolves.toEqual(LOST);
    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        { cipher, plainLength: 8192 },
        sourcesOf(world),
      ),
    ).resolves.toEqual(LOST);
    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        { cipher: rotated, plainLength: 4096 },
        sourcesOf(world),
      ),
    ).resolves.toEqual(LOST);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual(persisted.artifacts);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
  });

  it("refuses an upload whose attempt or fence differs from the job's", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const otherAttempt = seedUploadRow(world.clinicId, jobId, {
      attempt: 2,
      fence: 2,
      state: "uploaded",
    });
    const otherFence = seedUploadRow(world.clinicId, jobId, {
      attempt: 1,
      fence: 2,
      state: "uploaded",
    });
    const persisted = {
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    for (const uploadId of [otherAttempt, otherFence]) {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).resolves.toEqual(LOST);
    }
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
  });

  it("refuses a publication after the lease expired and changes nothing", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, -1, 30);
    const persisted = {
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(LOST);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
  });

  it("answers lost_lease after the reread once another attempt took the job", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const first = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    await store.recordFailure(fenceOf(first), "store_unavailable");
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    expect(second.attempt).toBe(2);
    const persisted = {
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    await expect(
      ledger.publish(publishJobOf(first), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(LOST);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
  });

  it("sees nothing and writes nothing across clinics, and each clinic reads only its own artifact", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const otherJobId = insertPublishJob(world, { otherClinic: true });
    const otherUploadId = seedUploadRow(world.otherClinicId, otherJobId, { state: "uploaded" });
    const otherArtifactId = seedArtifactRow(world.otherClinicId, otherJobId, otherUploadId);

    const foreign = { ...publishJobOf(lease), clinicId: world.otherClinicId };
    await expect(ledger.publish(foreign, uploadId, publication, sourcesOf(world))).resolves.toEqual(
      LOST,
    );
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);
    const own = await readVisibleArtifacts(app, world.clinicId);
    expect(own.map((row) => row.job_id)).toEqual([jobId]);
    expect(own.map((row) => row.id)).toEqual(
      readArtifactRows(world.clinicId, jobId).map((r) => r.id),
    );
    const theirs = await readVisibleArtifacts(app, world.otherClinicId);
    expect(theirs.map((row) => row.id)).toEqual([otherArtifactId]);
    expect(theirs[0]).toMatchObject({
      job_id: otherJobId,
      upload_id: otherUploadId,
      state: "ready",
    });
  });
});
