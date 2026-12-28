import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";
import { FieldCipher } from "@eyadex/secrets";

import { createPdfJobExecution, type PdfJobResult } from "../execute-pdf-job.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { PgPdfClinicEligibility } from "../persistence/pg-pdf-clinic-eligibility.ts";
import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import { PgPdfRenderInputs } from "../persistence/pg-pdf-render-inputs.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import type { LeasedPdfJob } from "../ports/pdf-job-store.ts";
import type { PdfLogoSource } from "../ports/pdf-logo-source.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";
import { runNextPdfJob } from "../rendering/run-next-pdf-job.ts";
import { cancelSyntheticActiveJobs, readJob, readUploadRows, urls } from "./pdf-job-fixtures.ts";
import {
  admittedCount,
  deleteFinanceFeature,
  enableFinanceFeature,
  insertPublishJob,
  seedPublishWorld,
  setClinicExpirySeconds,
} from "./pdf-publish-fixtures.ts";

let app: Database;
let store: PgPdfJobStore;
let ledger: PgPdfArtifactLedger;
let eligibility: PgPdfClinicEligibility;
let inputs: PgPdfRenderInputs;
const ids = { newId: randomUUID };
const cipher = new FieldCipher(new Map([[2, randomBytes(32)]]), 2);
const PDF_BYTES = Buffer.from("%PDF-1.7 end-to-end extra synthetic");
const logos: PdfLogoSource = {
  get: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
};

function memoryBlobs(onPut?: PdfBlobStore["put"]): PdfBlobStore {
  return {
    put: async (key, file, signal) => {
      if (onPut) return onPut(key, file, signal);
      for await (const _chunk of file.ciphertext()) {
        // drain ciphertext stream
      }
    },
    delete: async () => {},
    exists: async () => false,
  };
}

function makeRenderer(fn?: PdfModelRenderer["render"]): PdfModelRenderer {
  return { retired: false, render: fn ?? (async () => new Uint8Array(PDF_BYTES)) };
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

describe("createPdfJobExecution extra real-DB scenarios (p-s)", () => {
  it("stops without job write or PUT when the lease is superseded during render (p)", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    let putCalled = false;
    let leasedJob: LeasedPdfJob | undefined;
    let markLossObserved!: () => void;
    const lossObserved = new Promise<void>((resolve) => {
      markLossObserved = resolve;
    });
    const origHeartbeat = store.heartbeat.bind(store);
    const observedStore = {
      heartbeat: async (fence: Parameters<typeof origHeartbeat>[0]) => {
        const answer = await origHeartbeat(fence);
        if (answer.kind === "lost_lease") markLossObserved();
        return answer;
      },
      recordFailure: store.recordFailure.bind(store),
      supersede: store.supersede.bind(store),
    };
    const execute = createPdfJobExecution({
      store: observedStore,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs: memoryBlobs(async () => {
        putCalled = true;
      }),
      cipher,
      heartbeatMs: 10,
    });
    let result: PdfJobResult | undefined;
    await runNextPdfJob(
      makeRenderer(async () => {
        if (leasedJob === undefined) throw new Error("expected leased job before render");
        // Use the app adapter's async fenced write instead of synchronous psql so the event loop
        // stays free for any in-flight heartbeat transaction to release its row lock.
        await expect(store.supersede(leasedJob)).resolves.toEqual({ kind: "applied" });
        await lossObserved;
        return new Uint8Array(PDF_BYTES);
      }),
      store,
      world.clinicId,
      async (job, r) => {
        leasedJob = job;
        result = await execute(job, r, new AbortController().signal);
      },
    );
    expect(result?.outcome).toBe("lease_lost");
    expect(putCalled).toBe(false);
    expect(readJob(world.clinicId, jobId)).toMatchObject({
      status: "superseded",
      error_code: "superseded",
      lease_token: null,
    });
  });

  it("marks upload unknown with writer_stopped_at and cleanup_due_at when aborted before PUT (q)", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const stopping = new AbortController();
    const origHeartbeat = store.heartbeat.bind(store);
    const customStore = {
      heartbeat: async (f: Parameters<typeof origHeartbeat>[0]) => {
        stopping.abort();
        return origHeartbeat(f);
      },
      recordFailure: store.recordFailure.bind(store),
      supersede: store.supersede.bind(store),
    };
    const execWithAbort = createPdfJobExecution({
      store: customStore,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs: memoryBlobs(),
      cipher,
    });
    let result: PdfJobResult | undefined;
    await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
      result = await execWithAbort(job, r, stopping.signal);
    });
    expect(result).toMatchObject({
      outcome: "failed",
      code: "lease_expired",
      uploadLeftUnresolved: false,
    });
    const uploads = readUploadRows(world.clinicId, jobId);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.state).toBe("unknown");
    expect(uploads[0]!.writer_stopped_at).not.toBeNull();
    expect(uploads[0]!.cleanup_due_at).not.toBeNull();
  });

  it.each(["disabled", "deleted", "expired"] as const)(
    "cancels a job and decrements admittedCount when clinic finance/subscription is %s (r)",
    async (kind) => {
      const world = seedPublishWorld();
      const jobId = insertPublishJob(world);
      const before = Number(admittedCount());
      if (kind === "disabled") enableFinanceFeature(world.clinicId, false);
      else if (kind === "deleted") deleteFinanceFeature(world.clinicId);
      else setClinicExpirySeconds(world.clinicId, -60);

      const execute = createPdfJobExecution({
        store,
        ledger,
        eligibility,
        inputs,
        rendererRevision: "typst",
        logos,
        blobs: memoryBlobs(),
        cipher,
      });
      let result: PdfJobResult | undefined;
      await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
        result = await execute(job, r, new AbortController().signal);
      });
      expect(result?.outcome).toBe("cancelled");
      expect(readJob(world.clinicId, jobId)).toMatchObject({
        status: "cancelled",
        error_code: "cancelled",
        clinic_slot: null,
      });
      expect(Number(admittedCount())).toBe(before - 1);
    },
  );

  it("leaves clinic B's queued job untouched while clinic A executes, then publishes B (s)", async () => {
    const world = seedPublishWorld();
    const jobA = insertPublishJob(world);
    const jobB = insertPublishJob(world, { otherClinic: true });
    const beforeB = readJob(world.otherClinicId, jobB);
    const execute = createPdfJobExecution({
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: "typst",
      logos,
      blobs: memoryBlobs(),
      cipher,
    });
    await runNextPdfJob(makeRenderer(), store, world.clinicId, async (job, r) => {
      expect((await execute(job, r, new AbortController().signal)).outcome).toBe("published");
    });
    expect(readJob(world.clinicId, jobA).status).toBe("ready");
    expect(readJob(world.otherClinicId, jobB)).toEqual(beforeB);

    await runNextPdfJob(makeRenderer(), store, world.otherClinicId, async (job, r) => {
      expect((await execute(job, r, new AbortController().signal)).outcome).toBe("published");
    });
    expect(readJob(world.otherClinicId, jobB).status).toBe("ready");
  });
});
