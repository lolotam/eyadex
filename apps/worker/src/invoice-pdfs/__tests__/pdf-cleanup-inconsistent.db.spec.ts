import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
  readFullArtifact,
  readFullUpload,
  seedCleanupArtifact,
  seedCleanupUpload,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import { cancelSyntheticActiveJobs, seedWorld, urls } from "./pdf-job-fixtures.ts";

let app: Database;
let cleanup: PgPdfCleanupStore;
const DELAYS = { recheckMs: 120_000, reconcileMs: 45_000 };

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

interface InconsistentCase {
  readonly label: string;
  readonly state: PdfUploadState;
  readonly writerStopped: boolean;
  readonly artifactState: PdfArtifactState | null;
}

const CASES: readonly InconsistentCase[] = [
  {
    label: "uploaded stamped behind a ready artifact",
    state: "uploaded",
    writerStopped: true,
    artifactState: "ready",
  },
  {
    label: "uploaded stamped behind an expired artifact",
    state: "uploaded",
    writerStopped: true,
    artifactState: "expired",
  },
  {
    label: "uploaded unstamped with no artifact",
    state: "uploaded",
    writerStopped: false,
    artifactState: null,
  },
  {
    label: "published stamped with no artifact",
    state: "published",
    writerStopped: true,
    artifactState: null,
  },
  {
    label: "published stamped behind a deleting artifact",
    state: "published",
    writerStopped: true,
    artifactState: "deleting",
  },
  {
    label: "published stamped behind a deleted artifact",
    state: "published",
    writerStopped: true,
    artifactState: "deleted",
  },
  {
    label: "published unstamped behind a ready artifact",
    state: "published",
    writerStopped: false,
    artifactState: "ready",
  },
  {
    label: "unknown stamped behind a ready artifact",
    state: "unknown",
    writerStopped: true,
    artifactState: "ready",
  },
];

describe("PgPdfCleanupStore.advanceUpload inconsistent shapes (R3)", () => {
  it.each(CASES)("leaves $label as inconsistent without throwing or writing", async (shape) => {
    const world = seedWorld();
    const jobId = seedTerminalJob(world.clinicId, world.invoiceId, "superseded", {
      cleanupDueInSeconds: -5,
    });
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: shape.state,
      writerStopped: shape.writerStopped,
      cleanupDueInSeconds: -5,
    });
    const artifactId =
      shape.artifactState === null
        ? null
        : seedCleanupArtifact(world.clinicId, jobId, uploadId, { state: shape.artifactState })
            .artifactId;

    const beforeUpload = readFullUpload(world.clinicId, uploadId);
    const beforeArtifact =
      artifactId === null ? null : readFullArtifact(world.clinicId, artifactId);

    const answer = await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS);
    expect(answer).toEqual({ kind: "left", reason: "inconsistent" });
    expect(readFullUpload(world.clinicId, uploadId)).toEqual(beforeUpload);
    if (artifactId !== null) {
      expect(readFullArtifact(world.clinicId, artifactId)).toEqual(beforeArtifact);
    }
  });
});
