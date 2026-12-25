import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  clientConfigs: [] as Record<string, unknown>[],
  sent: [] as { command: unknown; options: { abortSignal?: AbortSignal } | undefined }[],
  sendImpl: vi.fn(),
  destroyImpl: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-s3")>();
  class FakeS3Client {
    constructor(config: Record<string, unknown>) {
      sdk.clientConfigs.push(config);
    }
    send(command: unknown, options?: { abortSignal?: AbortSignal }) {
      sdk.sent.push({ command, options });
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
function binaryBody(chunk: Buffer): Readable {
  return new Readable({
    read() {
      this.push(chunk);
      this.push(null);
    },
  });
}
const READER_CONFIG = {
  endpoint: "http://127.0.0.1:9000",
  bucket: "eyadex-invoice-pdfs-test",
  region: "me-central-1",
  accessKey: "reader-key-synthetic",
  secretKey: "reader-secret-synthetic",
};

describe("S3InvoicePdfObjects — mocked SDK invariants", () => {
  let adapter: S3InvoicePdfObjects;

  beforeEach(() => {
    sdk.clientConfigs.length = 0;
    sdk.sent.length = 0;
    sdk.sendImpl.mockReset();
    sdk.destroyImpl.mockReset();
    adapter = new S3InvoicePdfObjects(READER_CONFIG);
  });

  afterEach(() => {
    vi.useRealTimers();
    adapter.close();
  });

  it("constructs S3Client with forcePathStyle, maxAttempts: 1, configured region, and destroys once on close", () => {
    expect(sdk.clientConfigs).toHaveLength(1);
    expect(sdk.clientConfigs[0]).toMatchObject({
      endpoint: READER_CONFIG.endpoint,
      region: READER_CONFIG.region,
      forcePathStyle: true,
      maxAttempts: 1,
    });
    adapter.close();
    adapter.close();
    expect(sdk.destroyImpl).toHaveBeenCalledTimes(1);
  });

  it("passes credentials with leading and trailing spaces to S3Client verbatim", () => {
    const padded = new S3InvoicePdfObjects({
      ...READER_CONFIG,
      accessKey: "  reader-key-padded  ",
      secretKey: "  reader-secret-padded  ",
    });
    try {
      expect(sdk.clientConfigs.at(-1)).toMatchObject({
        credentials: {
          accessKeyId: "  reader-key-padded  ",
          secretAccessKey: "  reader-secret-padded  ",
        },
      });
    } finally {
      padded.close();
    }
  });

  it("sends Bucket and Key only with the caller's signal and starts no timer on GET", async () => {
    vi.useFakeTimers();
    const key = canonicalKey();
    const controller = new AbortController();
    sdk.sendImpl.mockResolvedValueOnce({
      Body: binaryBody(Buffer.from("ok")),
      ContentLength: 2,
    });
    const obj = await adapter.get(key, controller.signal);
    expect(sdk.sent).toHaveLength(1);
    const input = (sdk.sent[0]!.command as { input: Record<string, unknown> }).input;
    expect(Object.keys(input).sort()).toEqual(["Bucket", "Key"]);
    expect(input).toEqual({ Bucket: READER_CONFIG.bucket, Key: key });
    expect(sdk.sent[0]!.options?.abortSignal).toBe(controller.signal);
    expect(vi.getTimerCount()).toBe(0);
    obj.source.destroy();
  });

  it("skips SDK send when signal is already aborted before get()", async () => {
    const aborted = new AbortController();
    aborted.abort(new Error("caller_abort"));
    await expect(adapter.get(canonicalKey(), aborted.signal)).rejects.toThrow(
      "invoice_pdf_object_unavailable",
    );
    expect(sdk.sent).toHaveLength(0);
  });

  it("enforces exact 30,000 ms probe cap, aborts transport, clears timer on success and ignores unresponsive transport", async () => {
    vi.useFakeTimers();
    sdk.sendImpl.mockResolvedValueOnce({});
    await adapter.verifyBucket();
    expect(vi.getTimerCount()).toBe(0);

    let capturedSignal: AbortSignal | undefined;
    sdk.sendImpl.mockImplementationOnce((_cmd, opts) => {
      capturedSignal = opts?.abortSignal;
      return new Promise(() => undefined);
    });
    const pending = adapter.verifyBucket();
    let settled = false;
    const outcome = pending.then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    expect(capturedSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await outcome;
    expect(err).toMatchObject({
      name: "ConfigurationError",
      variables: ["INVOICE_PDF_READ_S3_BUCKET"],
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts exact 1 and MAX_STORED_LENGTH and rejects coerced/fractional lengths while destroying refused bodies", async () => {
    const minBody = binaryBody(Buffer.from("x"));
    sdk.sendImpl.mockResolvedValueOnce({ Body: minBody, ContentLength: 1 });
    const minAccepted = await adapter.get(canonicalKey(), new AbortController().signal);
    expect(minAccepted.storedLength).toBe(1);
    minAccepted.source.destroy();

    const okBody = binaryBody(Buffer.from("x"));
    sdk.sendImpl.mockResolvedValueOnce({ Body: okBody, ContentLength: MAX_STORED_LENGTH });
    const accepted = await adapter.get(canonicalKey(), new AbortController().signal);
    expect(accepted.storedLength).toBe(MAX_STORED_LENGTH);
    accepted.source.destroy();

    for (const bad of ["12", 12.5, MAX_STORED_LENGTH + 1, 0]) {
      const refusedBody = new Readable({ read() {} });
      const destroySpy = vi.spyOn(refusedBody, "destroy");
      sdk.sendImpl.mockResolvedValueOnce({ Body: refusedBody, ContentLength: bad });
      await expect(adapter.get(canonicalKey(), new AbortController().signal)).rejects.toThrow(
        "invoice_pdf_object_unavailable",
      );
      expect(destroySpy).toHaveBeenCalled();
    }

    sdk.sendImpl.mockResolvedValueOnce({ Body: "not-a-readable", ContentLength: 5 });
    await expect(adapter.get(canonicalKey(), new AbortController().signal)).rejects.toThrow(
      "invoice_pdf_object_unavailable",
    );
  });

  it("observes body errors, forwards fixed error (never raw), and fails on premature close", async () => {
    const errorBody = new Readable({ read() {} });
    sdk.sendImpl.mockResolvedValueOnce({ Body: errorBody, ContentLength: 10 });
    const errObj = await adapter.get(canonicalKey(), new AbortController().signal);
    const gotErr = new Promise<Error>((resolve) => errObj.source.once("error", resolve));
    errorBody.emit("error", new Error("raw_storage_error_canary"));
    const forwarded = await gotErr;
    expect(forwarded.message).toBe("invoice_pdf_object_unavailable");
    expect(forwarded.cause).toBeUndefined();

    const silentCutBody = new Readable({ read() {} });
    sdk.sendImpl.mockResolvedValueOnce({ Body: silentCutBody, ContentLength: 10 });
    const cutObj = await adapter.get(canonicalKey(), new AbortController().signal);
    const gotCut = new Promise<Error>((resolve) => cutObj.source.once("error", resolve));
    silentCutBody.destroy();
    const cutErr = await gotCut;
    expect(cutErr.message).toBe("invoice_pdf_object_unavailable");
  });

  it("destroys body on abort without draining, removes abort listener on settle, and rechecks abort at handoff", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const body = new Readable({ read() {} });
    const destroySpy = vi.spyOn(body, "destroy");
    sdk.sendImpl.mockResolvedValueOnce({ Body: body, ContentLength: 10 });
    const obj = await adapter.get(canonicalKey(), controller.signal);
    controller.abort(new Error("stop"));
    expect(destroySpy).toHaveBeenCalled();
    await new Promise<void>((resolve) => obj.source.once("close", resolve));
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    const handoff = new AbortController();
    const lateBody = new Readable({ read() {} });
    const lateDestroy = vi.spyOn(lateBody, "destroy");
    sdk.sendImpl.mockImplementationOnce(async () => {
      handoff.abort(new Error("late_abort"));
      return { Body: lateBody, ContentLength: 10 };
    });
    await expect(adapter.get(canonicalKey(), handoff.signal)).rejects.toThrow(
      "invoice_pdf_object_unavailable",
    );
    expect(lateDestroy).toHaveBeenCalled();
  });

  it("destroys underlying body when consumer destroys source and applies bounded backpressure", async () => {
    let reads = 0;
    const body = new Readable({
      highWaterMark: 16_384,
      read() {
        reads += 1;
        if (reads <= 20) this.push(Buffer.alloc(16_384, 0x41));
      },
    });
    const destroySpy = vi.spyOn(body, "destroy");
    sdk.sendImpl.mockResolvedValueOnce({ Body: body, ContentLength: 20 * 16_384 });
    const obj = await adapter.get(canonicalKey(), new AbortController().signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reads).toBeLessThan(20);
    const closed = new Promise<void>((resolve) => obj.source.once("close", resolve));
    obj.source.destroy();
    await closed;
    expect(destroySpy).toHaveBeenCalled();
    expect(() => body.emit("error", new Error("post_close_canary"))).not.toThrow();
  });

  it("emits a fresh Error instance for every refused GET", async () => {
    sdk.sendImpl.mockRejectedValue(new Error("boom"));
    const first = await adapter
      .get(canonicalKey(), new AbortController().signal)
      .catch((e: unknown) => e);
    const second = await adapter
      .get(canonicalKey(), new AbortController().signal)
      .catch((e: unknown) => e);
    expect(first).not.toBe(second);
  });
});
