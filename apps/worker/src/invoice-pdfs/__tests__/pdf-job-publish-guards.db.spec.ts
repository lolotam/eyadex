import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FieldCipher } from "@eyadex/secrets";

import { PDF_ARTIFACT_MAX_PLAIN_BYTES } from "../domain/pdf-artifact.ts";
import {
  holdJobLock,
  insertJob,
  owner,
  q,
  readJob,
  readUploadRows,
  seedUploadRow,
  setLeaseWindow,
} from "./pdf-job-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  seedPublishWorld,
  sourcesOf,
} from "./pdf-publish-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import { APPLIED, LOST, createUploadLedger, resetUploadWorld } from "./pdf-job-upload-support.ts";

const { ledger, store, claim, close } = createUploadLedger();

const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

// Every clinic and invoice id below comes from `randomUUID()` inside the fixtures, never from input.
const uuid = (value: string): string => `${q(value)}::uuid`;

function admitted(): string {
  return owner("SELECT admitted FROM invoice_pdf_capacity");
}

function jobCount(clinicId: string): string {
  return owner(`SELECT count(*) FROM invoice_pdf_jobs WHERE clinic_id=${uuid(clinicId)}`);
}

/**
 * Fills the ten per-clinic slots of every given clinic so the global admission cap is reached.
 * When `targetClinicId` is supplied, its slot 1 is left free for a real-version publishable job.
 */
function fillAdmissionCap(
  pairs: readonly (readonly [string, string])[],
  targetClinicId: string,
): void {
  const target = pairs.find(([clinicId]) => clinicId === targetClinicId)!;
  const others = pairs.filter(([clinicId]) => clinicId !== targetClinicId);
  const values = others.map(([clinicId, invoiceId]) => `(${uuid(clinicId)},${uuid(invoiceId)})`);
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    SELECT c.clinic_id,gen_random_uuid(),c.invoice_id,g.n,'typst:1:1:1','queued',0,0,0,g.n,
      clock_timestamp(),clock_timestamp()
    FROM (VALUES ${values.join(",")}) AS c(clinic_id,invoice_id)
    CROSS JOIN generate_series(1,10) AS g(n);
    INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    SELECT ${uuid(target[0])},gen_random_uuid(),${uuid(target[1])},g.n,'typst:1:1:1','queued',0,0,0,g.n,
      clock_timestamp(),clock_timestamp()
    FROM generate_series(2,10) AS g(n)`);
}

describe("PDF publication guards", () => {
  it("rechecks an expired lease after a blocking row lock", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, 1, 1);
    const hold = holdJobLock(world.clinicId, jobId, 3);
    await hold.ready;
    try {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).resolves.toEqual(LOST);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      hold.stop();
      await hold.done.catch(() => undefined);
    }
  });

  it.each(["allocated", "unknown"] as const)(
    "refuses an %s upload row that never reached uploaded",
    async (state) => {
      const world = seedPublishWorld();
      const jobId = insertPublishJob(world);
      const lease = await claim(world, jobId);
      const uploadId = seedUploadRow(world.clinicId, jobId, { state });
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
    },
  );

  it("refuses a plaintext length outside the domain bound and accepts the ceiling", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const persisted = {
      uploads: readUploadRows(world.clinicId, jobId),
      job: readJob(world.clinicId, jobId),
    };
    for (const plainLength of [0, PDF_ARTIFACT_MAX_PLAIN_BYTES + 1]) {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, { cipher, plainLength }, sourcesOf(world)),
      ).rejects.toBeInstanceOf(RangeError);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted.uploads);
      expect(readJob(world.clinicId, jobId)).toEqual(persisted.job);
    }

    const ceiling = { cipher, plainLength: PDF_ARTIFACT_MAX_PLAIN_BYTES };
    await expect(
      ledger.publish(publishJobOf(lease), uploadId, ceiling, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);
    expect(readArtifactRows(world.clinicId, jobId)[0]).toMatchObject({
      byte_length: String(PDF_ARTIFACT_MAX_PLAIN_BYTES),
      cipher_key_version: cipher.writeVersion,
    });
  });

  it("frees one global admission slot when a job is published", async () => {
    const worlds = Array.from({ length: 5 }, () => seedPublishWorld());
    const extra = seedPublishWorld();
    const world = worlds[0]!;
    fillAdmissionCap(
      worlds.flatMap((item) => [
        [item.clinicId, item.invoiceId],
        [item.otherClinicId, item.otherInvoiceId],
      ]),
      world.clinicId,
    );
    const targetJobId = insertPublishJob(world, { createdSecondsAgo: 60, slot: 1 });
    expect(admitted()).toBe("100");
    expect(() => insertJob(extra)).toThrow();
    expect(jobCount(extra.clinicId)).toBe("0");
    expect(admitted()).toBe("100");

    const result = await store.claimNext(world.clinicId);
    expect(result.kind).toBe("claimed");
    if (result.kind !== "claimed") throw new Error("expected a claimed PDF job");
    expect(result.job.jobId).toBe(targetJobId);
    const uploadId = seedUploadRow(world.clinicId, result.job.jobId, { state: "uploaded" });
    await expect(
      ledger.publish(publishJobOf(result.job), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);
    expect(admitted()).toBe("99");

    insertJob(extra);
    expect(jobCount(extra.clinicId)).toBe("1");
    expect(admitted()).toBe("100");
  });
});
