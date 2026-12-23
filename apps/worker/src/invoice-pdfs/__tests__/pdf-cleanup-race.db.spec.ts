import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { createPdfEvidenceSweep } from "../sweep-pdf-evidence.ts";
import {
  makeFakeBlobs,
  readFullUpload,
  seedCleanupUpload,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import { cancelSyntheticActiveJobs, q, seedWorld, urls } from "./pdf-job-fixtures.ts";
import { startInteractiveOwner, waitUntilAppBlockedOnLock } from "./pdf-lock-fixtures.ts";

let app: Database;
let expiry: PgPdfExpiryStore;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  expiry = new PgPdfExpiryStore(app);
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("concurrent sweeps on one job (A9)", () => {
  it("waits on the job lock and deletes the object at most once when another sweep already advanced the row", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -10,
    });
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "uploaded",
      writerStopped: true,
    });
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
    const blobs = makeFakeBlobs([key]);

    const holder = startInteractiveOwner(
      `BEGIN; SELECT id FROM invoice_pdf_jobs WHERE clinic_id=${q(world.clinicId)} AND id=${q(jobId)} FOR UPDATE;`,
    );
    try {
      await holder.ready;
      const waitingSweep = createPdfEvidenceSweep({ expiry, cleanup, blobs })
        .sweep(world.clinicId, new AbortController().signal)
        .catch((error: unknown) => error);

      // Wait until the sweep is genuinely blocked on the job row lock.
      expect(await waitUntilAppBlockedOnLock()).toBe(true);

      // Simulate the winning sweeper moving the upload to deleting with a future reconciliation time.
      holder.send(
        `UPDATE invoice_pdf_upload_attempts
           SET state='deleting', cleanup_due_at=clock_timestamp()+interval '60 seconds'
         WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)};
         COMMIT;`,
      );
      await holder.done;

      const report = await waitingSweep;
      expect(report).toMatchObject({ deleted: 0, storeFailed: 0, stillPresent: 0 });
      expect(blobs.deletes).toHaveLength(0);
      expect(readFullUpload(world.clinicId, uploadId).state).toBe("deleting");
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
    }
  });
});
