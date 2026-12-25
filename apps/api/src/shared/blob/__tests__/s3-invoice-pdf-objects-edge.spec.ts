import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { ConfigurationError } from "@eyadex/observability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  sendImpl: vi.fn(),
  destroyImpl: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-s3")>();
  class FakeS3Client {
    send(command: unknown, options?: { abortSignal?: AbortSignal }) {
      return sdk.sendImpl(command, options);
    }
    destroy() {
      sdk.destroyImpl();
    }
  }
  return { ...actual, S3Client: FakeS3Client };
});

import { S3InvoicePdfObjects } from "../s3-invoice-pdf-objects.ts";

const MAX_STORED_LENGTH = 7_290_332;
const canonicalKey = () => `clinic/${randomUUID()}/invoice-pdfs/${randomUUID()}/${randomUUID()}`;
const READER_CONFIG = {
  endpoint: "http://127.0.0.1:9000",
  bucket: "eyadex-invoice-pdfs-test",
  region: "me-central-1",
  accessKey: "reader-key-synthetic",
  secretKey: "reader-secret-synthetic",
};

function failingDestroyBody(error: Error): Readable {
  return new Readable({
    read() {},
    destroy(_err, callback) {
      callback(error);
    },
  });
}

async function expectBucketRefused(run: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigurationError);
  const err = caught as ConfigurationError;
  expect(err.variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
  expect(err.cause).toBeUndefined();
}

describe("S3InvoicePdfObjects — round 3 adapter edge contracts", () => {
  let adapter: S3InvoicePdfObjects;

  beforeEach(() => {
    sdk.sendImpl.mockReset();
    sdk.destroyImpl.mockReset();
    adapter = new S3InvoicePdfObjects(READER_CONFIG);
  });

  afterEach(() => {
    vi.useRealTimers();
    adapter.close();
  });

  it("2a: destroys refused body with its error observed so destroy errors never go uncaught", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      for (const bad of [undefined, 0, 12.5, "12", MAX_STORED_LENGTH + 1]) {
        const body = failingDestroyBody(new Error("refused_destroy_canary"));
        const destroySpy = vi.spyOn(body, "destroy");
        sdk.sendImpl.mockResolvedValueOnce({ Body: body, ContentLength: bad });
        await expect(adapter.get(canonicalKey(), new AbortController().signal)).rejects.toThrow(
          "invoice_pdf_object_unavailable",
        );
        expect(destroySpy).toHaveBeenCalled();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("2b: refuses objectMode and encoded non-binary Readable bodies without piping", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const objectBody = new Readable({ objectMode: true, read() {} });
      const encodedBody = new Readable({ read() {} });
      encodedBody.setEncoding("utf8");
      for (const body of [objectBody, encodedBody]) {
        const destroySpy = vi.spyOn(body, "destroy");
        const pipeSpy = vi.spyOn(body, "pipe");
        sdk.sendImpl.mockResolvedValueOnce({ Body: body, ContentLength: 10 });
        await expect(adapter.get(canonicalKey(), new AbortController().signal)).rejects.toThrow(
          "invoice_pdf_object_unavailable",
        );
        expect(pipeSpy).not.toHaveBeenCalled();
        expect(destroySpy).toHaveBeenCalled();
      }
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("2c: refuses an absent GetObject response with the fixed error, not TypeError", async () => {
    sdk.sendImpl.mockResolvedValueOnce(undefined);
    let caught: unknown;
    try {
      await adapter.get(canonicalKey(), new AbortController().signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(TypeError);
    expect((caught as Error).message).toBe("invoice_pdf_object_unavailable");
  });

  it("2d: verifyBucket(signal) refuses pre-aborted signal with zero sends and no timer", async () => {
    vi.useFakeTimers();
    const aborted = new AbortController();
    aborted.abort(new Error("caller_pre_abort"));
    await expectBucketRefused(() =>
      (adapter as unknown as { verifyBucket(signal?: AbortSignal): Promise<void> }).verifyBucket(
        aborted.signal,
      ),
    );
    expect(sdk.sendImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("2d: verifyBucket(signal) aborts probe, clears timer/listener, ignores late answer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    let capturedSignal: AbortSignal | undefined;
    let resolveLate!: (value: unknown) => void;
    sdk.sendImpl.mockImplementationOnce((_cmd, opts) => {
      capturedSignal = opts?.abortSignal;
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    });

    const pending = (
      adapter as unknown as { verifyBucket(signal?: AbortSignal): Promise<void> }
    ).verifyBucket(controller.signal);
    const outcome = pending.then(
      () => undefined,
      (err: unknown) => err,
    );
    controller.abort(new Error("stop_probe"));
    const err = await outcome;
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as ConfigurationError).variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
    expect(capturedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    resolveLate({});

    sdk.sendImpl.mockResolvedValueOnce({});
    await expect(
      (adapter as unknown as { verifyBucket(signal?: AbortSignal): Promise<void> }).verifyBucket(
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("2e: close() during an active probe rejects it, aborts transport, and clears timer", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    sdk.sendImpl.mockImplementationOnce((_cmd, opts) => {
      capturedSignal = opts?.abortSignal;
      return new Promise(() => undefined);
    });
    const pending = adapter.verifyBucket();
    const outcome = pending.then(
      () => undefined,
      (err: unknown) => err,
    );
    adapter.close();
    adapter.close();
    const err = await outcome;
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as ConfigurationError).variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
    expect(capturedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(sdk.destroyImpl).toHaveBeenCalledTimes(1);

    await expectBucketRefused(() => adapter.verifyBucket());
    expect(sdk.sendImpl).toHaveBeenCalledTimes(1);
  });

  it("2f: get() answering after close() rejects and destroys the late body safely", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      let resolveLate!: (value: unknown) => void;
      sdk.sendImpl.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLate = resolve;
          }),
      );
      const pending = adapter.get(canonicalKey(), new AbortController().signal);
      adapter.close();
      const lateBody = failingDestroyBody(new Error("late_destroy_canary"));
      const destroySpy = vi.spyOn(lateBody, "destroy");
      resolveLate({ Body: lateBody, ContentLength: 10 });
      await expect(pending).rejects.toThrow("invoice_pdf_object_unavailable");
      expect(destroySpy).toHaveBeenCalled();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("R04: refuses an undefined GetBucketVersioning response with bucket variable only", async () => {
    sdk.sendImpl.mockResolvedValueOnce(undefined);
    await expectBucketRefused(() => adapter.verifyBucket());
  });

  it("R05: clears probe timeout timer when transport rejects", async () => {
    vi.useFakeTimers();
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    sdk.sendImpl.mockRejectedValueOnce(new Error("probe_transport_fail"));
    await expectBucketRefused(() => adapter.verifyBucket());
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("2g: verifyBucket resolves when transport answers {} without a stop", async () => {
    sdk.sendImpl.mockResolvedValueOnce({});
    await expect(adapter.verifyBucket()).resolves.toBeUndefined();
  });

  it("2g: verifyBucket refuses an answer landing in the same tick as close()", async () => {
    const closeAdapter = new S3InvoicePdfObjects(READER_CONFIG);
    let resolveClose!: (value: unknown) => void;
    sdk.sendImpl.mockImplementationOnce(() => new Promise((resolve) => (resolveClose = resolve)));
    const closePending = closeAdapter.verifyBucket();
    resolveClose({});
    closeAdapter.close();
    const outcome = await closePending.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(ConfigurationError);
    expect((outcome as ConfigurationError).variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
    expect((outcome as Error).cause).toBeUndefined();
  });

  it("2g: verifyBucket(signal) refuses an answer landing in the same tick as abort()", async () => {
    const abortAdapter = new S3InvoicePdfObjects(READER_CONFIG);
    const caller = new AbortController();
    let resolveAbort!: (value: unknown) => void;
    sdk.sendImpl.mockImplementationOnce(() => new Promise((resolve) => (resolveAbort = resolve)));
    const abortPending = (
      abortAdapter as unknown as { verifyBucket(signal?: AbortSignal): Promise<void> }
    ).verifyBucket(caller.signal);
    resolveAbort({});
    caller.abort(new Error("same_tick_abort"));
    const outcome = await abortPending.then(
      () => undefined,
      (error: unknown) => error,
    );
    abortAdapter.close();
    expect(outcome).toBeInstanceOf(ConfigurationError);
    expect((outcome as ConfigurationError).variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
    expect((outcome as Error).cause).toBeUndefined();
  });
});
