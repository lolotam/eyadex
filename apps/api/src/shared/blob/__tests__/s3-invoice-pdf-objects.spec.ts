import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ConfigurationError } from "@eyadex/observability";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { S3InvoicePdfObjects } from "../s3-invoice-pdf-objects.ts";
import { createGate, LoopbackS3Store } from "./s3-invoice-pdf-objects-fixture.ts";

const canonicalKey = () => `clinic/${randomUUID()}/invoice-pdfs/${randomUUID()}/${randomUUID()}`;

const MAX_STORED_LENGTH = 7_290_332;

async function expectUnavailable(run: () => Promise<unknown>, label: string): Promise<Error> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(Error);
  const err = caught as Error;
  expect(err.message, label).toBe("invoice_pdf_object_unavailable");
  expect(err.cause, label).toBeUndefined();
  return err;
}

async function expectBucketConfigError(
  run: () => Promise<unknown>,
  label: string,
): Promise<ConfigurationError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(ConfigurationError);
  const err = caught as ConfigurationError;
  expect(err.name, label).toBe("ConfigurationError");
  expect(err.variables, label).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
  expect(err.message, label).toBe(
    "Invalid API configuration: INVOICE_PDF_READ_S3_BUCKET — see .env.example",
  );
  expect(err.cause, label).toBeUndefined();
  return err;
}

async function collectAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("S3InvoicePdfObjects — P21 probe, P22 permissions and P22 failure", () => {
  const store = new LoopbackS3Store();
  let adapter: S3InvoicePdfObjects;

  beforeAll(async () => {
    await store.start();
  });

  afterAll(async () => {
    await store.stop();
  });

  beforeEach(() => {
    store.reset();
    store.objects.clear();
    adapter = new S3InvoicePdfObjects(store.readerConfig());
  });

  afterEach(() => {
    vi.useRealTimers();
    adapter.close();
  });

  it("accepts a never-versioned bucket with a single GetBucketVersioning request", async () => {
    await expect(adapter.verifyBucket()).resolves.toBeUndefined();
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]).toMatchObject({
      principal: "reader",
      operation: "GetBucketVersioning",
    });
  });

  it.each(["Enabled", "Suspended", "UnknownState", ""])(
    "rejects bucket versioning status %j with fresh sanitized bucket error",
    async (status) => {
      store.versioningStatus = status;
      const first = await expectBucketConfigError(() => adapter.verifyBucket(), `first-${status}`);
      const second = await expectBucketConfigError(
        () => adapter.verifyBucket(),
        `second-${status}`,
      );
      expect(second).not.toBe(first);
      expect(store.requests).toHaveLength(2);
    },
  );

  it.each([403, 404, 500])("rejects bucket probe HTTP %i with one attempt only", async (code) => {
    store.override = (_req, res) => {
      res.writeHead(code, { "content-type": "application/xml" });
      res.end("<Error><Code>ProbeDenied</Code></Error>");
      return true;
    };
    await expectBucketConfigError(() => adapter.verifyBucket(), `http-${code}`);
    expect(store.requests).toHaveLength(1);
  });

  it("rejects verifyBucket after close() without sending any request", async () => {
    adapter.close();
    await expectBucketConfigError(() => adapter.verifyBucket(), "probe-after-close");
    expect(store.requests).toHaveLength(0);
  });

  it("enforces the 30s hard cap on verifyBucket and ignores a late success", async () => {
    vi.useFakeTimers();
    const gate = createGate();
    store.override = async (_req, res) => {
      gate.arrive();
      await gate.held;
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "content-type": "application/xml" });
        res.end("<VersioningConfiguration/>");
      }
      return true;
    };

    const pending = adapter.verifyBucket();
    const caught = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    await gate.arrived;
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await caught;
    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as ConfigurationError).variables).toEqual(["INVOICE_PDF_READ_S3_BUCKET"]);
    expect((error as Error).cause).toBeUndefined();
    expect(store.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    gate.release();
  });

  it("enforces distinct reader permissions in the loopback store and emits only GetBucketVersioning/GetObject", async () => {
    const key = canonicalKey();
    store.objects.set(key, {
      bytes: Buffer.from("sealed-bytes"),
      contentLength: 12,
      contentType: "application/octet-stream",
    });

    const probe = new S3Client({
      endpoint: store.endpoint,
      region: store.region,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: {
        accessKeyId: store.readerAccessKey,
        secretAccessKey: store.readerSecretKey,
      },
    });
    try {
      await expect(
        probe.send(new PutObjectCommand({ Bucket: store.bucket, Key: key, Body: "x" })),
      ).rejects.toThrow();
      await expect(
        probe.send(new DeleteObjectCommand({ Bucket: store.bucket, Key: key })),
      ).rejects.toThrow();
      await expect(
        probe.send(new ListObjectsV2Command({ Bucket: store.bucket })),
      ).rejects.toThrow();
      const offPrefix = `clinic/${randomUUID()}/finance-exports/${randomUUID()}/1.pdf`;
      store.objects.set(offPrefix, {
        bytes: Buffer.from("off-prefix-secret"),
        contentLength: 17,
        contentType: "application/pdf",
      });
      await expect(
        probe.send(new GetObjectCommand({ Bucket: store.bucket, Key: offPrefix })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    } finally {
      probe.destroy();
    }

    store.requests.length = 0;
    await adapter.verifyBucket();
    const obj = await adapter.get(key, new AbortController().signal);
    expect(obj.storedLength).toBe(12);
    expect(await collectAll(obj.source)).toEqual(Buffer.from("sealed-bytes"));
    expect(store.requests.map((r) => r.operation)).toEqual(["GetBucketVersioning", "GetObject"]);
  });

  it("sends zero wire requests for malformed keys, pre-aborted signals, or after close()", async () => {
    const badKeys = [
      `clinic/${randomUUID()}/finance-exports/${randomUUID()}/${randomUUID()}`,
      `clinic/${randomUUID().toUpperCase()}/invoice-pdfs/${randomUUID()}/${randomUUID()}`,
      `clinic/${randomUUID()}/invoice-pdfs/${randomUUID()}/${randomUUID()}.pdf`,
      `clinic/${randomUUID()}/invoice-pdfs/../${randomUUID()}/${randomUUID()}`,
      "",
    ];
    for (const bad of badKeys) {
      await expectUnavailable(() => adapter.get(bad, new AbortController().signal), bad);
    }

    const aborted = new AbortController();
    aborted.abort(new Error("caller_secret_reason"));
    await expectUnavailable(() => adapter.get(canonicalKey(), aborted.signal), "pre-aborted");

    adapter.close();
    const closedFirst = await expectUnavailable(
      () => adapter.get(canonicalKey(), new AbortController().signal),
      "closed-first",
    );
    const closedSecond = await expectUnavailable(
      () => adapter.get(canonicalKey(), new AbortController().signal),
      "closed-second",
    );
    expect(closedSecond).not.toBe(closedFirst);
    expect(store.requests).toHaveLength(0);
  });

  it.each([403, 404, 500])(
    "maps HTTP %i GET refusal to uniform error with one attempt",
    async (code) => {
      const key = canonicalKey();
      store.override = (_req, res) => {
        res.writeHead(code, { "content-type": "application/xml" });
        res.end("<Error><Code>Failed</Code></Error>");
        return true;
      };
      await expectUnavailable(() => adapter.get(key, new AbortController().signal), `get-${code}`);
      expect(store.requests).toHaveLength(1);
    },
  );

  it("maps a reset connection to uniform error with exactly one attempt", async () => {
    const key = canonicalKey();
    store.override = (req) => {
      req.socket.destroy();
      return true;
    };
    await expectUnavailable(() => adapter.get(key, new AbortController().signal), "reset");
    expect(store.requests).toHaveLength(1);
  });

  it("rejects missing, zero, or oversized ContentLength before handing back a stream", async () => {
    const key = canonicalKey();
    for (const badLength of [undefined, 0, MAX_STORED_LENGTH + 1]) {
      store.objects.set(key, {
        bytes: Buffer.from("abc"),
        contentLength: badLength,
        contentType: "application/octet-stream",
      });
      await expectUnavailable(
        () => adapter.get(key, new AbortController().signal),
        `length-${String(badLength)}`,
      );
    }
  });

  it("aborts in-flight GET and destroys the source stream without leaking caller reason", async () => {
    const key = canonicalKey();
    const gate = createGate();
    store.override = async (_req, res) => {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": 100,
      });
      res.write(Buffer.from("part1"));
      gate.arrive();
      await gate.held;
      if (!res.destroyed && !res.writableEnded) res.end(Buffer.from("part2"));
      return true;
    };
    const controller = new AbortController();
    const obj = await adapter.get(key, controller.signal);
    const readError = collectAll(obj.source).then(
      () => undefined,
      (error: unknown) => error,
    );
    await gate.arrived;
    controller.abort(new Error("raw_abort_canary"));
    const error = await readError;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("invoice_pdf_object_unavailable");
    expect((error as Error).cause).toBeUndefined();
    expect(obj.source.destroyed).toBe(true);
    gate.release();
  });
});
