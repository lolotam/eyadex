import { S3Client } from "@aws-sdk/client-s3";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VALID_READ_ENV } from "../blob/__tests__/invoice-pdf-api-config-fixture.ts";
import { createDeferred } from "../../modules/billing/__tests__/invoice-pdf-object-fixtures.ts";
import { S3InvoicePdfObjects } from "../blob/s3-invoice-pdf-objects.ts";
import { DATABASE } from "../database.provider.ts";
import { expectBootStopped } from "./invoice-pdf-api-boot-fixtures.ts";

const dbProof = vi.hoisted(() => ({
  calls: [] as unknown[],
  impl: undefined as ((db: unknown) => Promise<void>) | undefined,
}));

vi.mock("../invoice-pdf-prerequisites.ts", () => ({
  verifyInvoicePdfApiDatabase: (db: unknown) => {
    dbProof.calls.push(db);
    return dbProof.impl ? dbProof.impl(db) : Promise.resolve();
  },
}));

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";

const fakeDb = { withNoTenant: vi.fn() };
const fakeApp = {
  get: (token: unknown) => {
    if (token === DATABASE) return fakeDb;
    throw new Error(`unexpected token ${String(token)}`);
  },
} as unknown as NestFastifyApplication;

let verifyBucketSpy: ReturnType<typeof vi.spyOn>;
let destroySpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dbProof.calls.length = 0;
  dbProof.impl = undefined;
  verifyBucketSpy = vi
    .spyOn(S3InvoicePdfObjects.prototype, "verifyBucket")
    .mockResolvedValue(undefined);
  destroySpy = vi.spyOn(S3Client.prototype, "destroy").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("InvoicePdfBoot prove and release — unit (Groups 3a–3i)", () => {
  it("runs the database proof first with app.get(DATABASE), then exactly one bucket probe with a live signal (3a)", async () => {
    const dbGate = createDeferred<void>();
    const probeGate = createDeferred<void>();
    const order: string[] = [];
    dbProof.impl = async () => {
      order.push("db:start");
      await dbGate.promise;
      order.push("db:end");
    };
    let capturedSignal: AbortSignal | undefined;
    verifyBucketSpy.mockImplementation(async (signal?: AbortSignal) => {
      capturedSignal = signal;
      order.push("bucket:start");
      await probeGate.promise;
      order.push("bucket:end");
    });

    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    let settled = false;
    const proving = boot!.prove(fakeApp).then(() => {
      settled = true;
    });

    expect(dbProof.calls).toEqual([fakeDb]);
    expect(verifyBucketSpy).not.toHaveBeenCalled();

    dbGate.resolve();
    await vi.waitFor(() => expect(verifyBucketSpy).toHaveBeenCalledTimes(1));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(settled).toBe(false);

    probeGate.resolve();
    await proving;
    expect(settled).toBe(true);
    expect(order).toEqual(["db:start", "db:end", "bucket:start", "bucket:end"]);
    await boot!.release();
  });

  it("rejects with the exact database proof error and never calls the bucket probe (3b)", async () => {
    const failure = new Error("db_proof_sentinel");
    dbProof.impl = async () => {
      throw failure;
    };
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    let caught: unknown;
    try {
      await boot!.prove(fakeApp);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(verifyBucketSpy).not.toHaveBeenCalled();
    await boot!.release();
  });

  it("rejects with the exact bucket probe error after one call with no retry (3c)", async () => {
    const failure = new Error("bucket_probe_sentinel");
    verifyBucketSpy.mockRejectedValue(failure);
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    let caught: unknown;
    try {
      await boot!.prove(fakeApp);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(verifyBucketSpy).toHaveBeenCalledTimes(1);
    await boot!.release();
  });

  it("rejects a second prove() as stopped without making any call, even after a good first proof (3d)", async () => {
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    await boot!.prove(fakeApp);
    expect(dbProof.calls).toHaveLength(1);
    expect(verifyBucketSpy).toHaveBeenCalledTimes(1);

    await expectBootStopped(boot!.prove(fakeApp));
    expect(dbProof.calls).toHaveLength(1);
    expect(verifyBucketSpy).toHaveBeenCalledTimes(1);
    await boot!.release();
  });

  it("rejects prove() after release() before any prove, and closes the client once (3e)", async () => {
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    await boot!.release();
    expect(destroySpy).toHaveBeenCalledTimes(1);

    await expectBootStopped(boot!.prove(fakeApp));
    expect(dbProof.calls).toHaveLength(0);
    expect(verifyBucketSpy).not.toHaveBeenCalled();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("waits for a held database proof during release(), skips bucket probe, and closes once (3f)", async () => {
    const dbGate = createDeferred<void>();
    dbProof.impl = () => dbGate.promise;
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();

    const proving = boot!.prove(fakeApp);
    const proveCheck = expectBootStopped(proving);
    proveCheck.catch(() => undefined);
    let releaseDone = false;
    const releasing = boot!.release().then(() => {
      releaseDone = true;
    });

    await Promise.resolve();
    expect(releaseDone).toBe(false);
    expect(destroySpy).not.toHaveBeenCalled();

    dbGate.resolve();
    await releasing;
    await proveCheck;
    expect(releaseDone).toBe(true);
    expect(verifyBucketSpy).not.toHaveBeenCalled();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("aborts a held probe signal on release(), rejects prove as stopped, and destroys once after settlement (3g)", async () => {
    const probeGate = createDeferred<void>();
    const probeEntered = createDeferred<void>();
    let capturedSignal: AbortSignal | undefined;
    verifyBucketSpy.mockImplementation(async (signal?: AbortSignal) => {
      capturedSignal = signal;
      probeEntered.resolve();
      await probeGate.promise;
    });

    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    let entered = false;
    const provePromise = boot!.prove(fakeApp);
    const proveCheck = expectBootStopped(provePromise);
    proveCheck.catch(() => undefined);
    let proveDone = false;
    void provePromise.then(
      () => {
        proveDone = true;
      },
      () => {
        proveDone = true;
      },
    );
    await Promise.race([
      probeEntered.promise.then(() => {
        entered = true;
      }),
      provePromise.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    if (!entered && proveDone) {
      await proveCheck;
      expect(entered).toBe(true);
    }

    let releaseDone = false;
    const releasing = boot!.release().then(() => {
      releaseDone = true;
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(releaseDone).toBe(false);

    probeGate.resolve();
    await releasing;
    await proveCheck;
    expect(releaseDone).toBe(true);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("rejects prove() as stopped even when a held probe resolves validly after release() began (3h)", async () => {
    const probeGate = createDeferred<void>();
    const probeEntered = createDeferred<void>();
    verifyBucketSpy.mockImplementation(async () => {
      probeEntered.resolve();
      await probeGate.promise;
    });

    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    let entered = false;
    const provePromise = boot!.prove(fakeApp);
    const proveCheck = expectBootStopped(provePromise);
    proveCheck.catch(() => undefined);
    await Promise.race([
      probeEntered.promise.then(() => {
        entered = true;
      }),
      provePromise.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    if (!entered) {
      await proveCheck;
      expect(entered).toBe(true);
    }

    const releasing = boot!.release();
    probeGate.resolve();
    await releasing;
    await proveCheck;
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("destroys the S3Client exactly once when release() is called repeatedly after a good proof (3i)", async () => {
    const boot = composeInvoicePdfs({ ...VALID_READ_ENV });
    expect(boot).not.toBeNull();
    await boot!.prove(fakeApp);
    await boot!.release();
    await boot!.release();
    await boot!.release();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });
});
