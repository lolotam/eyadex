import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { pdfUploadCleanupDecision } from "../domain/pdf-cleanup-decision.ts";
import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { cancelSyntheticActiveJobs, seedWorld, urls } from "./pdf-job-fixtures.ts";
import {
  seedNonTerminalJob,
  seedTerminalJobWithId,
  seedUploadAndArtifact,
  type NonTerminalStatus,
  type TerminalStatus,
} from "./pdf-scan-fixtures.ts";
import { SCAN_SHAPE_CASES } from "./pdf-scan-shapes.ts";

let app: Database;
let scans: PgPdfScanStore;

const LISTING_METHODS = [
  "deletingDue",
  "stampedUnknowns",
  "orphanUploads",
  "retiredPublications",
  "expiredAllocations",
  "dueUnknowns",
] as const;

type ListingMethod = (typeof LISTING_METHODS)[number];

function expectedListing(
  state: PdfUploadState,
  writerStopped: boolean,
  liveAttempt: boolean,
  artifact: PdfArtifactState | null,
  due: boolean,
  deadlinePassed: boolean,
): ListingMethod | null {
  const decision = pdfUploadCleanupDecision({
    state,
    writerStopped,
    liveAttempt,
    jobTerminal: false,
    artifact,
    due,
    deadlinePassed,
  });
  if (decision.kind === "resume") return "deletingDue";
  if (decision.kind === "delete") {
    if (state === "unknown") return "stampedUnknowns";
    if (state === "uploaded") return "orphanUploads";
    if (state === "published") return "retiredPublications";
  }
  if (decision.kind === "unproven") {
    if (state === "allocated") return "expiredAllocations";
    if (state === "unknown") return "dueUnknowns";
  }
  return null;
}

async function readAllListings(
  clinicId: string,
): Promise<Record<ListingMethod, readonly string[]>> {
  const out = {} as Record<ListingMethod, readonly string[]>;
  for (const method of LISTING_METHODS) {
    out[method] = await scans[method](clinicId, PDF_SWEEP_PAGE);
  }
  return out;
}

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  scans = new PgPdfScanStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfScanStore upload listings (A9)", () => {
  it.each(SCAN_SHAPE_CASES)(
    "matches the decision oracle for $label on a non-terminal job",
    async (shape) => {
      const world = seedWorld();
      const jobId = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
        attempt: 2,
        fence: 2,
      });
      const uploadId = seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: shape.live ? 2 : 1,
        fence: shape.live ? 2 : 1,
        state: shape.state,
        writerStopped: shape.writerStopped,
        cleanupDueInSeconds: shape.due ? -10 : 300,
        deadlineInSeconds: shape.deadlinePassed ? -10 : 300,
        artifactState: shape.artifact,
      });
      const want = expectedListing(
        shape.state,
        shape.writerStopped,
        shape.live,
        shape.artifact,
        shape.due,
        shape.deadlinePassed,
      );
      const actual = await readAllListings(world.clinicId);
      for (const method of LISTING_METHODS) {
        expect(actual[method]).toEqual(method === want ? [uploadId] : []);
      }
    },
  );

  it("excludes positive shapes on every terminal job status", async () => {
    const statuses: readonly TerminalStatus[] = ["failed", "cancelled", "superseded", "expired"];
    for (const status of statuses) {
      const world = seedWorld();
      const jobId = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), status, {
        cleanupDueInSeconds: -10,
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 1,
        state: "deleting",
        writerStopped: true,
        cleanupDueInSeconds: -10,
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 2,
        state: "unknown",
        writerStopped: true,
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 3,
        state: "uploaded",
        writerStopped: true,
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 4,
        state: "published",
        writerStopped: true,
        artifactState: "expired",
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 5,
        state: "allocated",
        writerStopped: false,
        deadlineInSeconds: -10,
      });
      seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 6,
        state: "unknown",
        writerStopped: false,
        cleanupDueInSeconds: -10,
      });
      const actual = await readAllListings(world.clinicId);
      for (const method of LISTING_METHODS) expect(actual[method]).toEqual([]);
    }
  });

  it("lists positive shapes across all four non-terminal job statuses", async () => {
    const statuses: readonly NonTerminalStatus[] = ["queued", "running", "retry_wait", "ready"];
    for (const status of statuses) {
      const world = seedWorld();
      const jobId = seedNonTerminalJob(world.clinicId, world.invoiceId, status, {
        attempt: status === "running" || status === "retry_wait" ? 2 : 1,
        fence: status === "running" || status === "retry_wait" ? 2 : 1,
      });
      const uploadId = seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: 1,
        fence: 1,
        state: "uploaded",
        writerStopped: true,
      });
      expect(await scans.orphanUploads(world.clinicId, PDF_SWEEP_PAGE)).toEqual([uploadId]);
    }
  });

  // The contract names both attempt and fence in the shared live-attempt fragment read in seven places,
  // so both equalities are pinned even though no application writer produces a partial match today.
  it.each([
    {
      label: "attempt matches but fence differs",
      jobAttempt: 2,
      jobFence: 3,
      rowAttempt: 2,
      rowFence: 2,
    },
    {
      label: "fence matches but attempt differs",
      jobAttempt: 2,
      jobFence: 2,
      rowAttempt: 1,
      rowFence: 2,
    },
  ])(
    "lists a stamped uploaded row when $label on a running job",
    async ({ jobAttempt, jobFence, rowAttempt, rowFence }) => {
      const world = seedWorld();
      const jobId = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
        attempt: jobAttempt,
        fence: jobFence,
      });
      const uploadId = seedUploadAndArtifact(world.clinicId, jobId, {
        attempt: rowAttempt,
        fence: rowFence,
        state: "uploaded",
        writerStopped: true,
      });
      expect(await scans.orphanUploads(world.clinicId, PDF_SWEEP_PAGE)).toEqual([uploadId]);
    },
  );
});
