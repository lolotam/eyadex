import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDispatcherOutbox, type DispatcherOutbox } from "@eyadex/db";

import {
  cancelSyntheticActiveJobs,
  dispatcherUrl,
  seedPurgeClinic,
  seedTerminalChains,
  survivingIds,
} from "./pdf-purge-fixtures.ts";

let outbox: DispatcherOutbox;

beforeAll(() => {
  outbox = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await outbox.close();
});

const daysAgo = (days: number, offsetSeconds = 0) =>
  `clock_timestamp() - interval '${days} days' - interval '${offsetSeconds} seconds'`;

describe("invoice PDF purge batch caps (A10)", () => {
  it("caps each table independently at 100", async () => {
    // 1. 101 eligible deleted artifacts; keep uploads and jobs recent.
    const cArtifacts = seedPurgeClinic();
    const artChains = seedTerminalChains(
      cArtifacts.clinicId,
      cArtifacts.invoiceId,
      Array.from({ length: 101 }, (_, i) => ({
        jobUpdatedAt: daysAgo(1),
        uploadState: "deleted" as const,
        uploadDeletedAt: daysAgo(1),
        uploadTerminalAt: daysAgo(1),
        artifactState: "deleted" as const,
        // i=0 is newest (8 days ago), i=100 is oldest (8 days + 100s ago).
        artifactDeletedAt: daysAgo(8, i),
      })),
    );
    await expect(outbox.purgeInvoicePdfEvidence(cArtifacts.clinicId)).resolves.toBeUndefined();
    const artAfter1 = survivingIds(cArtifacts.clinicId);
    expect(artAfter1.artifacts).toEqual([artChains[0]!.artifactId!]);
    expect(artAfter1.uploads).toHaveLength(101);
    expect(artAfter1.jobs).toHaveLength(101);

    await expect(outbox.purgeInvoicePdfEvidence(cArtifacts.clinicId)).resolves.toBeUndefined();
    const artAfter2 = survivingIds(cArtifacts.clinicId);
    expect(artAfter2.artifacts).toEqual([]);
    expect(artAfter2.uploads).toHaveLength(101);
    expect(artAfter2.jobs).toHaveLength(101);

    // 2. 101 eligible deleted uploads (no artifacts); keep jobs recent.
    const cUploads = seedPurgeClinic();
    const upChains = seedTerminalChains(
      cUploads.clinicId,
      cUploads.invoiceId,
      Array.from({ length: 101 }, (_, i) => ({
        jobUpdatedAt: daysAgo(1),
        uploadState: "deleted" as const,
        uploadDeletedAt: daysAgo(8, i),
        uploadTerminalAt: daysAgo(10),
        withArtifact: false,
      })),
    );
    await expect(outbox.purgeInvoicePdfEvidence(cUploads.clinicId)).resolves.toBeUndefined();
    const upAfter1 = survivingIds(cUploads.clinicId);
    expect(upAfter1.uploads).toEqual([upChains[0]!.uploadId!]);
    expect(upAfter1.jobs).toHaveLength(101);

    await expect(outbox.purgeInvoicePdfEvidence(cUploads.clinicId)).resolves.toBeUndefined();
    const upAfter2 = survivingIds(cUploads.clinicId);
    expect(upAfter2.uploads).toEqual([]);
    expect(upAfter2.jobs).toHaveLength(101);

    // 3. 101 eligible terminal jobs (no children).
    const cJobs = seedPurgeClinic();
    const jobChains = seedTerminalChains(
      cJobs.clinicId,
      cJobs.invoiceId,
      Array.from({ length: 101 }, (_, i) => ({
        jobUpdatedAt: daysAgo(8, i),
        withUpload: false,
        withArtifact: false,
      })),
    );
    await expect(outbox.purgeInvoicePdfEvidence(cJobs.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(cJobs.clinicId).jobs).toEqual([jobChains[0]!.jobId]);

    await expect(outbox.purgeInvoicePdfEvidence(cJobs.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(cJobs.clinicId).jobs).toEqual([]);

    // 4. 100 eligible chains removed in one call (100 artifacts + 100 uploads + 100 jobs).
    const cChains = seedPurgeClinic();
    seedTerminalChains(
      cChains.clinicId,
      cChains.invoiceId,
      Array.from({ length: 100 }, (_, i) => ({
        jobUpdatedAt: daysAgo(9, i),
        uploadState: "deleted" as const,
        artifactState: "deleted" as const,
      })),
    );
    await expect(outbox.purgeInvoicePdfEvidence(cChains.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(cChains.clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
  });
});
