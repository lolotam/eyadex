import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";
import { FieldCipher, SealedFile } from "@eyadex/secrets";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { pdfSealRef } from "../domain/pdf-seal-ref.ts";
import { createPdfJobExecution, type PdfJobResult } from "../execute-pdf-job.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { PgPdfClinicEligibility } from "../persistence/pg-pdf-clinic-eligibility.ts";
import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import { PgPdfRenderInputs } from "../persistence/pg-pdf-render-inputs.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import type { PdfLogoSource } from "../ports/pdf-logo-source.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";
import { runNextPdfJob } from "../rendering/run-next-pdf-job.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  owner,
  q,
  readJob,
  readUploadRows,
  retryWaitJob,
  secondsFromDbNow,
  urls,
} from "./pdf-job-fixtures.ts";
import { insertPublishJob, seedPublishWorld, setClinicStatus } from "./pdf-publish-fixtures.ts";
import { movePatientRevision } from "./pdf-render-fixtures.ts";

let app: Database;
let store: PgPdfJobStore;
let ledger: PgPdfArtifactLedger;
let eligibility: PgPdfClinicEligibility;
let inputs: PgPdfRenderInputs;
const ids = { newId: randomUUID };
const cipher = new FieldCipher(new Map([[2, randomBytes(32)]]), 2);
const PDF_BYTES = Buffer.from("%PDF-1.7 end-to-end synthetic invoice");

function makeMemoryBlobs(onPut?: PdfBlobStore["put"]): {
  blobs: PdfBlobStore;
  objects: Map<string, Buffer>;
} {
  const objects = new Map<string, Buffer>();
  const blobs: PdfBlobStore = {
    put: async (key, file, signal) => {
      if (onPut) {
        await onPut(key, file, signal);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of file.ciphertext()) chunks.push(Buffer.from(chunk));
      objects.set(key, Buffer.concat(chunks));
    },
    delete: async (key) => {
      objects.delete(key);
    },
    exists: async (key) => objects.has(key),
  };
  return { blobs, objects };
}

const logos: PdfLogoSource = {
  get: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
};

function makeRenderer(fn?: PdfModelRenderer["render"]): PdfModelRenderer {
  return {
    retired: false,
    render: fn ?? (async () => new Uint8Array(PDF_BYTES)),
  };
}

beforeAll(() => {
  app = createDatabase({ url: urls().app, role: "eyadex_app", ids, transactionTimeoutMs: 20_000 });
  store = new PgPdfJobStore(app, ids, "typst");
  ledger = new PgPdfArtifactLedger(app, ids);
  eligibility = new PgPdfClinicEligibility(app);
  inputs = new PgPdfRenderInputs(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("createPdfJobExecution against real PostgreSQL (eyadex_app)", () => {
  it("publishes an artifact end to end that round-trips through pdfSealRef", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const { blobs, objects } = makeMemoryBlobs();
    let result: PdfJobResult | undefined;
    const execute = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs,
      cipher,
    });

    const slot = await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
      result = await execute(job, r, new AbortController().signal);
    });

    expect(slot).toBe("processed");
    expect(result).toEqual({
      outcome: "published",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(readJob(world.clinicId, jobId)).toMatchObject({ status: "ready", clinic_slot: null });
    const uploads = readUploadRows(world.clinicId, jobId);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.state).toBe("published");
    expect(uploads[0]!.writer_stopped_at).not.toBeNull();
    const artifacts = readArtifactRows(world.clinicId, jobId);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      state: "ready",
      cipher_key_version: 2,
      byte_length: String(PDF_BYTES.length),
    });

    const stored = objects.get(uploads[0]!.storage_key);
    expect(stored).toBeDefined();
    const signal = new AbortController().signal;
    const received = await SealedFile.receive(
      Readable.from([stored!]),
      cipher,
      world.clinicId,
      pdfSealRef(jobId, uploads[0]!.id),
      signal,
    );
    try {
      await received.verify(signal);
      const chunks: Buffer[] = [];
      for await (const chunk of received.plaintext(signal)) chunks.push(chunk);
      expect(Buffer.concat(chunks).equals(PDF_BYTES)).toBe(true);
    } finally {
      await received.dispose();
    }
  });

  it("cancels a job for an ineligible clinic and releases its slot", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    setClinicStatus(world.clinicId, "suspended");
    const { blobs } = makeMemoryBlobs();
    let result: PdfJobResult | undefined;
    const execute = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs,
      cipher,
    });

    await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
      result = await execute(job, r, new AbortController().signal);
    });
    expect(result?.outcome).toBe("cancelled");
    expect(readJob(world.clinicId, jobId)).toMatchObject({
      status: "cancelled",
      error_code: "cancelled",
      clinic_slot: null,
    });
  });

  it("supersedes when inputs turn stale before rendering or between upload and publish", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    movePatientRevision(world.clinicId, world.patientId);
    const { blobs } = makeMemoryBlobs();
    let result: PdfJobResult | undefined;
    const execute = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs,
      cipher,
    });
    await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
      result = await execute(job, r, new AbortController().signal);
    });
    expect(result?.outcome).toBe("superseded");
    expect(readJob(world.clinicId, jobId).status).toBe("superseded");

    const world2 = seedPublishWorld();
    const jobId2 = insertPublishJob(world2);
    const { blobs: blobs2 } = makeMemoryBlobs(async () => {
      movePatientRevision(world2.clinicId, world2.patientId);
    });
    let result2: PdfJobResult | undefined;
    const execute2 = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs: blobs2,
      cipher,
    });
    await runNextPdfJob(makeRenderer(), store, world2.clinicId, async (job, r) => {
      result2 = await execute2(job, r, new AbortController().signal);
    });
    expect(result2?.outcome).toBe("superseded");
    expect(readJob(world2.clinicId, jobId2).status).toBe("superseded");
  });

  it("retries store failures at 30 s and 120 s and marks unknown without writer_stopped_at", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const { blobs } = makeMemoryBlobs(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });
    const execute = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs,
      cipher,
    });
    const results: PdfJobResult[] = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
        results.push(await execute(job, r, new AbortController().signal));
      });
      if (attempt < 3) {
        const expectedDelay = attempt === 1 ? 30 : 120;
        const waiting = readJob(world.clinicId, jobId);
        expect(waiting).toMatchObject({
          status: "retry_wait",
          error_code: "store_unavailable",
          attempt,
          retry_count: attempt,
        });
        expect(waiting.clinic_slot).not.toBeNull();
        expect(waiting.next_attempt_at).not.toBeNull();
        const delaySec = secondsFromDbNow(waiting.next_attempt_at!);
        expect(delaySec).toBeGreaterThan(expectedDelay - 5);
        expect(delaySec).toBeLessThan(expectedDelay + 5);
        retryWaitJob(world.clinicId, jobId, { attempt, retryCount: attempt, inSeconds: 0 });
      }
    }

    expect(results.every((r) => r.outcome === "failed" && r.uploadLeftUnresolved)).toBe(true);
    expect(readJob(world.clinicId, jobId)).toMatchObject({
      status: "failed",
      attempt: 3,
      retry_count: 2,
      clinic_slot: null,
      error_code: "store_unavailable",
    });
    const uploads = readUploadRows(world.clinicId, jobId);
    expect(uploads).toHaveLength(3);
    for (const upload of uploads) {
      expect(upload.state).toBe("unknown");
      expect(upload.writer_stopped_at).toBeNull();
    }
    expect(
      owner(`SELECT count(*) FROM invoice_pdf_artifacts WHERE clinic_id=${q(world.clinicId)}`),
    ).toBe("0");
  });
});
