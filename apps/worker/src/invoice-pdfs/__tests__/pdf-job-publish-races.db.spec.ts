import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FieldCipher } from "@eyadex/secrets";

import { q, readJob, readUploadRows, seedUploadRow } from "./pdf-job-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  seedPublishWorld,
  sourcesOf,
} from "./pdf-publish-fixtures.ts";
import {
  clearPublishPauseTrigger,
  installPublishPauseTrigger,
  startInteractiveOwner,
  waitUntilAppBlockedOnLock,
  waitUntilBackendBlockedOnLock,
  waitUntilPublishPauseFired,
} from "./pdf-lock-fixtures.ts";
import { APPLIED, createUploadLedger, resetUploadWorld } from "./pdf-job-upload-support.ts";

const { ledger, claim, close } = createUploadLedger();
const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(() => {
  clearPublishPauseTrigger();
  resetUploadWorld();
});

afterAll(async () => {
  clearPublishPauseTrigger();
  resetUploadWorld();
  await close();
});

describe("PDF publication concurrency and lock order", () => {
  it.each([
    {
      name: "suspension",
      updateSql: (clinicId: string) =>
        `UPDATE clinics SET status='suspended' WHERE id=${q(clinicId)};`,
    },
    {
      name: "expiry",
      updateSql: (clinicId: string) =>
        `UPDATE clinics SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${q(clinicId)};`,
    },
    {
      name: "finance disable",
      updateSql: (clinicId: string) =>
        `UPDATE clinic_features SET enabled=false WHERE clinic_id=${q(clinicId)} AND module='finance';`,
    },
  ])(
    "refuses as ineligible when $name commits while publication waits for clinics FOR UPDATE",
    async ({ updateSql }) => {
      const world = seedPublishWorld();
      const jobId = insertPublishJob(world);
      const lease = await claim(world, jobId);
      const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

      const holder = startInteractiveOwner(
        `BEGIN; SELECT id FROM clinics WHERE id=${q(world.clinicId)} FOR UPDATE;`,
      );
      try {
        await holder.ready;
        const publishPromise = ledger.publish(
          publishJobOf(lease),
          uploadId,
          publication,
          sourcesOf(world),
        );
        expect(await waitUntilAppBlockedOnLock()).toBe(true);
        holder.send(`${updateSql(world.clinicId)}\nCOMMIT;\n\\q\n`);
        await holder.done;

        await expect(publishPromise).resolves.toEqual({ kind: "refused", reason: "ineligible" });
        expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
        expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
        expect(readJob(world.clinicId, jobId).status).toBe("running");
      } finally {
        holder.close();
        await holder.done.catch(() => undefined);
      }
    },
  );

  it("settles consistently without deadlock against admission lock order", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

    const admission = startInteractiveOwner(`BEGIN;
      SELECT id FROM patients WHERE clinic_id=${q(world.clinicId)} AND id=${q(world.patientId)} FOR NO KEY UPDATE;
      SELECT id FROM invoices WHERE clinic_id=${q(world.clinicId)} AND id=${q(world.invoiceId)} FOR UPDATE;
      SELECT id FROM branches WHERE clinic_id=${q(world.clinicId)} AND id=${q(world.branchId)} FOR SHARE;
      SELECT id FROM clinics WHERE id=${q(world.clinicId)} FOR SHARE;`);
    try {
      await admission.ready;
      const publishPromise = ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world),
      );
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      admission.send(`UPDATE invoice_pdf_jobs
        SET status='superseded',error_code='superseded',fence=fence+1,clinic_slot=NULL,
          lease_token=NULL,lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,
          ready_until=NULL,cleanup_due_at=clock_timestamp()
        WHERE clinic_id=${q(world.clinicId)} AND id=${q(jobId)};
        COMMIT;
        \\q`);
      await admission.done;

      await expect(publishPromise).resolves.toEqual({ kind: "lost_lease" });
      expect(readJob(world.clinicId, jobId).status).toBe("superseded");
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    } finally {
      admission.close();
      await admission.done.catch(() => undefined);
    }
  });

  it("blocks an owner patient rename until publication commits", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    installPublishPauseTrigger(1.2);
    const renamer = startInteractiveOwner(`BEGIN; SELECT 1;`);
    try {
      await renamer.ready;
      const publishPromise = ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world),
      );
      expect(await waitUntilPublishPauseFired()).toBe(true);
      renamer.send(
        `UPDATE patients SET full_name='After Publish' WHERE clinic_id=${q(world.clinicId)} AND id=${q(world.patientId)};\nCOMMIT;\n\\q\n`,
      );
      expect(await waitUntilBackendBlockedOnLock(renamer.appName, 4_000)).toBe(true);
      await expect(publishPromise).resolves.toEqual(APPLIED);
      await renamer.done;
      expect(readJob(world.clinicId, jobId).status).toBe("ready");
    } finally {
      renamer.close();
      await renamer.done.catch(() => undefined);
      clearPublishPauseTrigger();
    }
  });
});
