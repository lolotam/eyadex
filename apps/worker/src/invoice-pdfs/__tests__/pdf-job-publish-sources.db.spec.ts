import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FieldCipher } from "@eyadex/secrets";

import { readJob, readUploadRows, seedUploadRow } from "./pdf-job-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  addSecondBranch,
  addSecondPatient,
  bumpInvoiceVersion,
  deleteFinanceFeature,
  enableFinanceFeature,
  insertPublishJob,
  publishJobOf,
  relinkInvoiceBranch,
  relinkInvoicePatient,
  renameBranch,
  renameClinic,
  renamePatient,
  seedPublishWorld,
  setClinicExpirySeconds,
  setClinicLogo,
  setClinicStatus,
  sourcesOf,
} from "./pdf-publish-fixtures.ts";
import { APPLIED, createUploadLedger, resetUploadWorld } from "./pdf-job-upload-support.ts";

const { ledger, claim, close } = createUploadLedger();
const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

function expectNothingWritten(clinicId: string, jobId: string): void {
  expect(readArtifactRows(clinicId, jobId)).toEqual([]);
  expect(readUploadRows(clinicId, jobId)[0]!.state).toBe("uploaded");
  expect(readJob(clinicId, jobId).status).toBe("running");
}

describe("PDF publication source and eligibility checks", () => {
  it.each([
    {
      name: "patient display change",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => renamePatient(w.clinicId, w.patientId),
    },
    {
      name: "clinic name change",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => renameClinic(w.clinicId),
    },
    {
      name: "clinic logo key change",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => setClinicLogo(w.clinicId),
    },
    {
      name: "branch display change",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => renameBranch(w.clinicId, w.branchId),
    },
    {
      name: "invoice version change",
      mutate: (w: ReturnType<typeof seedPublishWorld>) =>
        bumpInvoiceVersion(w.clinicId, w.invoiceId),
    },
    {
      name: "invoice re-linked to another patient",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => {
        const second = addSecondPatient(w.clinicId, w.branchId);
        relinkInvoicePatient(w.clinicId, w.invoiceId, second);
      },
    },
    {
      name: "invoice re-linked to another branch",
      mutate: (w: ReturnType<typeof seedPublishWorld>) => {
        const second = addSecondBranch(w.clinicId);
        relinkInvoiceBranch(w.clinicId, w.invoiceId, second);
      },
    },
  ])("refuses publication as stale on $name and writes nothing", async ({ mutate }) => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    mutate(world);

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual({ kind: "refused", reason: "stale" });
    expectNothingWritten(world.clinicId, jobId);
  });

  it("refuses as stale when the caller names a missing or wrong patient or branch", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

    for (const override of [
      { patientId: randomUUID() },
      { branchId: randomUUID() },
      { patientId: world.otherPatientId },
      { branchId: world.otherBranchId },
    ]) {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world, override)),
      ).resolves.toEqual({ kind: "refused", reason: "stale" });
      expectNothingWritten(world.clinicId, jobId);
    }
  });

  it.each([
    {
      name: "suspended clinic",
      mutate: (clinicId: string) => setClinicStatus(clinicId, "suspended"),
    },
    {
      name: "expired subscription",
      mutate: (clinicId: string) => setClinicExpirySeconds(clinicId, -1),
    },
    {
      name: "finance disabled",
      mutate: (clinicId: string) => enableFinanceFeature(clinicId, false),
    },
    {
      name: "finance feature row missing",
      mutate: (clinicId: string) => deleteFinanceFeature(clinicId),
    },
  ])("refuses publication as ineligible for $name and writes nothing", async ({ mutate }) => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    mutate(world.clinicId);

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual({ kind: "refused", reason: "ineligible" });
    expectNothingWritten(world.clinicId, jobId);
  });

  it.each(["trial", "active"] as const)(
    "publishes when clinic is %s with a future expiry and finance enabled",
    async (status) => {
      const world = seedPublishWorld();
      setClinicStatus(world.clinicId, status);
      setClinicExpirySeconds(world.clinicId, 3600);
      enableFinanceFeature(world.clinicId, true);
      const jobId = insertPublishJob(world);
      const lease = await claim(world, jobId);
      const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).resolves.toEqual(APPLIED);
    },
  );

  it("refuses as renderer_mismatch when the trusted renderer differs from the job prefix", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world, { rendererRevision: "typst-next" }),
      ),
    ).resolves.toEqual({ kind: "refused", reason: "renderer_mismatch" });
    expectNothingWritten(world.clinicId, jobId);
  });

  it("enforces precedence: ineligible beats renderer_mismatch beats stale", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

    renamePatient(world.clinicId, world.patientId);
    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world, { rendererRevision: "other-renderer" }),
      ),
    ).resolves.toEqual({ kind: "refused", reason: "renderer_mismatch" });
    expectNothingWritten(world.clinicId, jobId);

    setClinicStatus(world.clinicId, "suspended");
    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world, { rendererRevision: "other-renderer" }),
      ),
    ).resolves.toEqual({ kind: "refused", reason: "ineligible" });
    expectNothingWritten(world.clinicId, jobId);
  });
});
