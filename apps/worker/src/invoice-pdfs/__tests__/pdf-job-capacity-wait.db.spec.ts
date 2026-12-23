import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { insertJob, owner, q, readJob, seedWorld, setLeaseWindow } from "./pdf-job-fixtures.ts";
import { waitUntilDbClockAfter } from "./pdf-publish-fixtures.ts";
import { startInteractiveOwner, waitUntilAppBlockedOnLock } from "./pdf-lock-fixtures.ts";
import {
  APPLIED,
  LOST,
  createUploadLedger,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";

const { store, claim, close } = createUploadLedger();

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

function readLeaseUntil(clinicId: string, jobId: string): string {
  return owner(
    `SELECT lease_until::text FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)}`,
  );
}

describe("PDF lease clock recheck after capacity wait (#206)", () => {
  it("answers lost_lease when supersede waits on invoice_pdf_capacity past the lease", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    setLeaseWindow(world.clinicId, jobId, 3, 10);
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);
    const before = readJob(world.clinicId, jobId);

    const holder = startInteractiveOwner(
      "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
    );
    let pending: Promise<unknown> | undefined;
    try {
      await holder.ready;
      pending = store.supersede(fenceOf(lease));
      void pending.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(pending).resolves.toEqual(LOST);
      expect(readJob(world.clinicId, jobId)).toEqual(before);

      // Expiry recovery finishes it afterwards.
      await expect(store.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });
      expect(readJob(world.clinicId, jobId)).toMatchObject({
        status: "retry_wait",
        error_code: "lease_expired",
      });
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (pending !== undefined) await pending.catch(() => undefined);
    }
  });

  it("answers lost_lease when a terminal recordFailure waits on invoice_pdf_capacity past the lease", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    setLeaseWindow(world.clinicId, jobId, 3, 10);
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);
    const before = readJob(world.clinicId, jobId);

    const holder = startInteractiveOwner(
      "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
    );
    let pending: Promise<unknown> | undefined;
    try {
      await holder.ready;
      pending = store.recordFailure(fenceOf(lease), "cancelled");
      void pending.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(pending).resolves.toEqual(LOST);
      expect(readJob(world.clinicId, jobId)).toEqual(before);

      await expect(store.claimNext(world.clinicId)).resolves.toEqual({ kind: "empty" });
      expect(readJob(world.clinicId, jobId)).toMatchObject({
        status: "retry_wait",
        error_code: "lease_expired",
      });
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (pending !== undefined) await pending.catch(() => undefined);
    }
  });

  it("applies a retry_wait recordFailure without waiting on invoice_pdf_capacity", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const holder = startInteractiveOwner(
      "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
    );
    try {
      await holder.ready;
      await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(
        APPLIED,
      );
      expect(readJob(world.clinicId, jobId).status).toBe("retry_wait");
    } finally {
      holder.send("COMMIT;\n\\q\n");
      holder.close();
      await holder.done.catch(() => undefined);
    }
  });

  it.each([
    {
      label: "supersede",
      run: (f: ReturnType<typeof fenceOf>) => store.supersede(f),
      expectedStatus: "superseded",
    },
    {
      label: "terminal recordFailure",
      run: (f: ReturnType<typeof fenceOf>) => store.recordFailure(f, "cancelled"),
      expectedStatus: "cancelled",
    },
  ])(
    "applies $label when invoice_pdf_capacity is released before the lease expires",
    async ({ run, expectedStatus }) => {
      const world = seedWorld();
      const jobId = insertJob(world);
      const lease = await claim(world, jobId);
      const holder = startInteractiveOwner(
        "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
      );
      let pending: Promise<unknown> | undefined;
      try {
        await holder.ready;
        pending = run(fenceOf(lease));
        void pending.catch(() => undefined);
        expect(await waitUntilAppBlockedOnLock()).toBe(true);
        holder.send("COMMIT;\n\\q\n");
        await holder.done;

        await expect(pending).resolves.toEqual(APPLIED);
        expect(readJob(world.clinicId, jobId).status).toBe(expectedStatus);
      } finally {
        holder.close();
        await holder.done.catch(() => undefined);
        if (pending !== undefined) await pending.catch(() => undefined);
      }
    },
  );
});
