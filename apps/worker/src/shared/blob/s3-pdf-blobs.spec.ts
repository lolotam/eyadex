import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ConfigurationError } from "@eyadex/observability";

import { PdfCauseError, pdfFailureFromError } from "../../invoice-pdfs/domain/pdf-artifact.ts";
import { S3PdfBlobs } from "./s3-pdf-blobs.ts";

let server: Server;
let store: S3PdfBlobs;
let status = 200;
let versioning: string | undefined;
let holdResponse: Gate | undefined;
let firstChunk: Gate | undefined;
/** Lets a test wait for the request to reach the server and keep the response open. */
const createGate = () => {
  let arrive!: () => void;
  let release!: () => void;
  return {
    arrived: new Promise<void>((resolve) => (arrive = resolve)),
    held: new Promise<void>((resolve) => (release = resolve)),
    arrive,
    release,
  };
};
type Gate = ReturnType<typeof createGate>;
const requests: {
  method: string;
  path: string;
  tag: string | undefined;
  length: string | undefined;
  type: string | undefined;
  ifNoneMatch: string | undefined;
  bytes: Buffer;
}[] = [];
const sample = () => ({
  storedLength: 6,
  ciphertext: () => Readable.from([Buffer.from("sample")]),
});
const key = `clinic/${randomUUID()}/invoice-pdfs/${randomUUID()}/${randomUUID()}`;
const idle = () => new AbortController().signal;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (new URL(req.url!, "http://storage.test").searchParams.has("versioning")) {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(
        `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${versioning === undefined ? "" : `<Status>${versioning}</Status>`}</VersioningConfiguration>`,
      );
      return;
    }
    const chunks = [];
    try {
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
        firstChunk?.arrive();
      }
    } catch (error) {
      if (req.aborted) return;
      throw error;
    }
    requests.push({
      method: req.method!,
      path: req.url!,
      tag: req.headers["x-amz-tagging"] as string | undefined,
      length: req.headers["content-length"] as string | undefined,
      type: req.headers["content-type"] as string | undefined,
      ifNoneMatch: req.headers["if-none-match"],
      bytes: Buffer.concat(chunks),
    });
    const gate = holdResponse;
    if (gate) {
      gate.arrive();
      await gate.held;
    }
    if (res.destroyed) return;
    res.writeHead(status);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  store = new S3PdfBlobs({
    endpoint: `http://127.0.0.1:${address.port}`,
    bucket: "pdfs-test",
    region: "us-east-1",
    accessKey: randomBytes(12).toString("hex"),
    secretKey: randomBytes(24).toString("hex"),
  });
});
afterAll(async () => {
  store.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  status = 200;
  versioning = undefined;
  holdResponse = undefined;
});

describe("private PDF object store", () => {
  it("accepts a never-versioned bucket without bucket listing", async () => {
    const count = requests.length;
    await expect(store.verifyBucket()).resolves.toBeUndefined();
    expect(requests).toHaveLength(count);
  });

  it.each(["Enabled", "Suspended"])("refuses %s versioning before claiming jobs", async (value) => {
    versioning = value;
    const failure = await store.verifyBucket().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ConfigurationError);
    expect((failure as Error).message).toContain("INVOICE_PDF_BLOB_S3_BUCKET");
  });

  it("fails closed when bucket metadata is denied", async () => {
    status = 403;
    const failure = await store.verifyBucket().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ConfigurationError);
    expect((failure as Error).message).toContain("INVOICE_PDF_BLOB_S3_BUCKET");
  });

  it("uploads with the sealed length, the octet-stream type and the invoice PDF tag", async () => {
    await store.put(key, sample(), idle());
    expect(requests.at(-1)).toMatchObject({
      method: "PUT",
      ifNoneMatch: "*",
      tag: "eyadex-kind=invoice-pdf",
      type: "application/octet-stream",
      length: "6",
      bytes: Buffer.from("sample"),
    });
    expect(requests.at(-1)?.path).toContain(`/pdfs-test/${key}`);
  });

  it("rejects a conflicting PUT without retrying as an unconditional write", async () => {
    status = 412;
    const before = requests.length;
    await expect(store.put(key, sample(), idle())).rejects.toThrow("pdf_store_unavailable");
    expect(requests.slice(before).map((request) => request.ifNoneMatch)).toEqual(["*"]);
  });

  it("rejects a ciphertext read failure after the server receives the first bytes", async () => {
    const body = new Readable({ read() {} });
    const failure = new Error("synthetic read error");
    const gate = createGate();
    firstChunk = gate;
    const timeout = AbortSignal.timeout(3000);
    try {
      const result = store.put(key, { storedLength: 6, ciphertext: () => body }, timeout);
      body.push(Buffer.from("abc"));
      await gate.arrived;
      body.destroy(failure);
      await expect(result).rejects.toMatchObject({
        pdfCause: "pdf_store_unavailable",
        cause: failure,
      });
      expect(timeout.aborted).toBe(false);
    } finally {
      firstChunk = undefined;
      body.destroy();
    }
  });

  it("deletes idempotently and stats one key without listing", async () => {
    status = 204;
    await store.delete(key, idle());
    expect(requests.at(-1)?.method).toBe("DELETE");
    status = 200;
    expect(await store.exists(key, idle())).toBe(true);
    expect(requests.at(-1)?.method).toBe("HEAD");
    status = 404;
    expect(await store.exists(key, idle())).toBe(false);
    await expect(store.delete(key, idle())).resolves.toBeUndefined();
  });

  it("refuses a key outside the invoice PDF prefix before sending any request", async () => {
    const count = requests.length;
    const foreign = `clinic/${randomUUID()}/finance-exports/${randomUUID()}/${randomUUID()}`;
    const traversal = `clinic/${randomUUID()}/invoice-pdfs/../../etc/passwd`;
    const notUuid = `clinic/not-a-uuid/invoice-pdfs/${randomUUID()}/${randomUUID()}`;
    for (const refused of [foreign, traversal, notUuid]) {
      await expect(store.delete(refused, idle())).rejects.toThrow("invalid_pdf_key");
      await expect(store.exists(refused, idle())).rejects.toThrow("invalid_pdf_key");
      await expect(store.put(refused, sample(), idle())).rejects.toThrow("invalid_pdf_key");
    }
    expect(requests).toHaveLength(count);
  });

  it("classifies a denied stat as permanent and keeps the SDK error for the log", async () => {
    status = 403;
    const failure = await store.exists(key, idle()).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_store_rejected");
    expect((failure as Error).message).toBe("pdf_store_rejected");
    expect((failure as Error).message).not.toContain("pdfs-test");
    expect((failure as Error).message).not.toContain(key);
    const decision = pdfFailureFromError(failure);
    expect(decision).toMatchObject({ code: "store_unavailable", logCode: "pdf_store_rejected" });
    expect(decision.original).not.toBe(failure);
    expect(
      (decision.original as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode,
    ).toBe(403);
    await expect(store.delete(key, idle())).rejects.toThrow("pdf_store_rejected");
    await expect(store.put(key, sample(), idle())).rejects.toThrow("pdf_store_rejected");
  });

  it("keeps a transient server fault transient", async () => {
    status = 500;
    await expect(store.exists(key, idle())).rejects.toThrow("pdf_store_unavailable");
  });

  it.each([408, 409, 412, 429])("keeps a %i client status transient", async (value) => {
    status = value;
    await expect(store.exists(key, idle())).rejects.toThrow("pdf_store_unavailable");
  });

  it("treats a missing bucket on upload as a permanent rejection", async () => {
    status = 404;
    await expect(store.put(key, sample(), idle())).rejects.toThrow("pdf_store_rejected");
  });

  it("raises the unavailable cause when the store cannot be reached", async () => {
    const unreachable = new S3PdfBlobs({
      endpoint: "http://127.0.0.1:1",
      bucket: "pdfs-test",
      region: "us-east-1",
      accessKey: randomBytes(12).toString("hex"),
      secretKey: randomBytes(24).toString("hex"),
    });
    try {
      await expect(unreachable.exists(key, idle())).rejects.toThrow("pdf_store_unavailable");
    } finally {
      unreachable.close();
    }
  });

  it("rethrows the reason a caller aborted with before sending any request", async () => {
    const count = requests.length;
    const control = new AbortController();
    const reason = new PdfCauseError("pdf_lease_aborted");
    control.abort(reason);
    await expect(store.put(key, sample(), control.signal)).rejects.toBe(reason);
    expect(requests).toHaveLength(count);
    expect(pdfFailureFromError(reason).code).toBe("lease_expired");
  });

  it("keeps a mid-request abort reason instead of classifying it as a store fault", async () => {
    const count = requests.length;
    const gate = createGate();
    holdResponse = gate;
    const control = new AbortController();
    const reason = new PdfCauseError("pdf_cancelled");
    try {
      const pending = store.put(key, sample(), control.signal);
      await gate.arrived;
      expect(requests).toHaveLength(count + 1);
      control.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(pdfFailureFromError(reason).code).toBe("cancelled");
    } finally {
      holdResponse = undefined;
      gate.release();
    }
  });
});
