import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import {
  cancelSyntheticActiveJobs,
  expireJob,
  insertJob,
  owner,
  q,
  readJob,
  retryWaitJob,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";

let app: Database;
let typstStore: PgPdfJobStore;
let otherStore: PgPdfJobStore;

beforeAll(() => {
  const ids = { newId: randomUUID };
  app = createDatabase({ url: urls().app, role: "eyadex_app", ids, transactionTimeoutMs: 20_000 });
  typstStore = new PgPdfJobStore(app, ids, "typst");
  otherStore = new PgPdfJobStore(app, ids, "typst-next");
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

function setRenderRevision(clinicId: string, jobId: string, revision: string): void {
  owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    UPDATE invoice_pdf_jobs SET render_revision=${q(revision)}
    WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
}

describe("PDF claim trusted renderer prefix filter", () => {
  it("rejects an invalid trusted renderer revision at construction", () => {
    const ids = { newId: randomUUID };
    expect(() => new PgPdfJobStore(app, ids, "")).toThrow(TypeError);
    expect(() => new PgPdfJobStore(app, ids, "typst:1:1:1")).toThrow(TypeError);
    expect(() => new PgPdfJobStore(app, ids, "r".repeat(251))).toThrow(TypeError);
  });

  it("leaves foreign-prefix queued and retry_wait jobs untouched and keeps their slot", async () => {
    const world = seedWorld();
    const foreignQueued = insertJob(world, { createdSecondsAgo: 120 });
    setRenderRevision(world.clinicId, foreignQueued, "typst-next:1:1:1");
    const foreignRetry = insertJob(world, { createdSecondsAgo: 90 });
    setRenderRevision(world.clinicId, foreignRetry, "typst-next:1:1:1");
    retryWaitJob(world.clinicId, foreignRetry, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const ownQueued = insertJob(world, { createdSecondsAgo: 60 });

    const beforeQueued = readJob(world.clinicId, foreignQueued);
    const beforeRetry = readJob(world.clinicId, foreignRetry);

    const claimed = await typstStore.claimNext(world.clinicId);
    expect(claimed.kind).toBe("claimed");
    if (claimed.kind === "claimed") expect(claimed.job.jobId).toBe(ownQueued);

    expect(readJob(world.clinicId, foreignQueued)).toEqual(beforeQueued);
    expect(readJob(world.clinicId, foreignRetry)).toEqual(beforeRetry);
    expect(beforeQueued.lease_token).toBeNull();
    expect(beforeQueued.clinic_slot).not.toBeNull();
    expect(beforeRetry.lease_token).toBeNull();
    expect(beforeRetry.clinic_slot).not.toBeNull();

    // A worker configured with the other prefix claims them in oldest-due order.
    const nextClaim = await otherStore.claimNext(world.clinicId);
    expect(nextClaim.kind).toBe("claimed");
    if (nextClaim.kind === "claimed") expect(nextClaim.job.jobId).toBe(foreignQueued);
  });

  it("does not recover an expired running job of another prefix, while its own worker recovers it", async () => {
    const world = seedWorld();
    const foreignExpired = insertJob(world, { createdSecondsAgo: 120 });
    setRenderRevision(world.clinicId, foreignExpired, "typst-next:1:1:1");
    expireJob(world.clinicId, foreignExpired, 1, 0);
    const ownExpired = insertJob(world, { createdSecondsAgo: 60 });
    expireJob(world.clinicId, ownExpired, 1, 0);

    const foreignBefore = readJob(world.clinicId, foreignExpired);
    await expect(typstStore.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });

    expect(readJob(world.clinicId, ownExpired)).toMatchObject({
      status: "retry_wait",
      retry_count: 1,
    });
    expect(readJob(world.clinicId, foreignExpired)).toEqual(foreignBefore);

    // Other-prefix worker recovers its own expired row.
    await expect(otherStore.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });
    expect(readJob(world.clinicId, foreignExpired)).toMatchObject({
      status: "retry_wait",
      retry_count: 1,
    });
  });

  it("recovers all 9 own-prefix expired rows without counting an older foreign expired row (10-slot clinic cap)", async () => {
    const world = seedWorld();
    // Schema cap (0077): invoice_pdf_clinic_capacity allows at most 10 active rows per clinic,
    // so 20 own + 1 foreign in one clinic is impossible; prove the cap boundary at 9 own + 1 older foreign.
    const foreignExpired = insertJob(world, { createdSecondsAgo: 600 });
    setRenderRevision(world.clinicId, foreignExpired, "typst-next:1:1:1");
    expireJob(world.clinicId, foreignExpired, 1, 0);
    const ownExpired = Array.from({ length: 9 }, (_, i) => {
      const id = insertJob(world, { createdSecondsAgo: 120 - i });
      expireJob(world.clinicId, id, 1, 0);
      return id;
    });
    const foreignBefore = readJob(world.clinicId, foreignExpired);

    await expect(typstStore.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });
    for (const id of ownExpired) {
      expect(readJob(world.clinicId, id)).toMatchObject({
        status: "retry_wait",
        retry_count: 1,
      });
    }
    expect(readJob(world.clinicId, foreignExpired)).toEqual(foreignBefore);
  });

  it("keeps cross-clinic isolation under prefix filtering", async () => {
    const world = seedWorld();
    const foreign = insertJob(world, { otherClinic: true });
    setRenderRevision(world.otherClinicId, foreign, "typst:1:1:1");
    await expect(typstStore.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });
    const other = await typstStore.claimNext(world.otherClinicId);
    expect(other.kind).toBe("claimed");
    if (other.kind === "claimed") expect(other.job.jobId).toBe(foreign);
  });
});
