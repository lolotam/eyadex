import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import type { PdfUploadState } from "../domain/pdf-publication.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
  readFullJob,
  seedCleanupArtifact,
  seedCleanupUpload,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";

let app: Database;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

const SHAPES: readonly {
  readonly label: string;
  readonly state: PdfUploadState;
  readonly writerStopped: boolean;
  readonly readyArtifact: boolean;
}[] = [
  {
    label: "stamped allocated with no artifact",
    state: "allocated",
    writerStopped: true,
    readyArtifact: false,
  },
  {
    label: "unstamped uploaded with no artifact",
    state: "uploaded",
    writerStopped: false,
    readyArtifact: false,
  },
  {
    label: "stamped unknown behind a ready artifact",
    state: "unknown",
    writerStopped: true,
    readyArtifact: true,
  },
];

describe("PgPdfCleanupStore.settleJob with inconsistent evidence", () => {
  it.each(SHAPES)(
    "defers the job marker by one recheck interval for $label",
    async ({ state, writerStopped, readyArtifact }) => {
      const world = seedWorld();
      const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "superseded", {
        cleanupDueInSeconds: -5,
      });
      const uploadId = seedCleanupUpload(world.clinicId, jobId, {
        state,
        writerStopped,
        cleanupDueInSeconds: null,
        deadlineInSeconds: -5,
      });
      if (readyArtifact) {
        seedCleanupArtifact(world.clinicId, jobId, uploadId, { state: "ready" });
      }

      expect(await cleanup.settleJob(world.clinicId, jobId)).toEqual({
        kind: "settled",
        marker: "moved",
        uploads: 1,
        deleted: 0,
      });
      const afterFirst = readFullJob(world.clinicId, jobId);
      const ahead = secondsFromDbNow(afterFirst.cleanup_due_at!);
      expect(ahead).toBeGreaterThan(59 * 60);
      expect(ahead).toBeLessThan(61 * 60);

      expect(await cleanup.settleJob(world.clinicId, jobId)).toEqual({ kind: "gone" });
      expect(readFullJob(world.clinicId, jobId).updated_at).toBe(afterFirst.updated_at);
    },
  );

  it("uses an earlier deleting row's due time instead of the inconsistent recheck interval", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "superseded", {
      cleanupDueInSeconds: -5,
    });
    seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      state: "allocated",
      writerStopped: true,
      cleanupDueInSeconds: null,
      deadlineInSeconds: -5,
    });
    seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      state: "deleting",
      writerStopped: true,
      cleanupDueInSeconds: 45,
    });

    expect(await cleanup.settleJob(world.clinicId, jobId)).toEqual({
      kind: "settled",
      marker: "moved",
      uploads: 2,
      deleted: 0,
    });
    const ahead = secondsFromDbNow(readFullJob(world.clinicId, jobId).cleanup_due_at!);
    expect(ahead).toBeGreaterThan(35);
    expect(ahead).toBeLessThan(55);
  });
});
