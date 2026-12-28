import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PdfCauseError } from "../../invoice-pdfs/domain/pdf-artifact.ts";
import { PDF_LOGO_MAX_BYTES } from "../../invoice-pdfs/domain/pdf-logo.ts";
import { S3PdfLogos } from "./s3-pdf-logos.ts";

const CLINIC = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e7f";
const LOGO_ID = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f80";
const KEY = `clinic/${CLINIC}/logo/${LOGO_ID}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);

let server: Server;
let logos: S3PdfLogos;
let mode:
  | "ok"
  | "empty"
  | "status"
  | "no_such_bucket"
  | "oversize"
  | "truncated"
  | "mismatch"
  | "slow"
  | "hold" = "ok";
let status = 200;
let requests: { method: string; path: string }[] = [];
const allMethods = new Set<string>();
let holdRelease: (() => void) | undefined;
let resolveArrived: (() => void) | undefined;
let arrived = new Promise<void>((resolve) => {
  resolveArrived = resolve;
});
let resolveServerAborted: (() => void) | undefined;
let serverAborted = new Promise<void>((resolve) => {
  resolveServerAborted = resolve;
});

beforeAll(async () => {
  server = createServer(async (req, res) => {
    requests.push({ method: req.method!, path: req.url! });
    allMethods.add(req.method!);
    req.once("close", () => {
      if (!res.writableEnded) resolveServerAborted?.();
    });
    if (mode === "status") {
      res.writeHead(status);
      res.end();
      return;
    }
    if (mode === "empty") {
      res.writeHead(200, { "content-length": "0" });
      res.end();
      return;
    }
    if (mode === "no_such_bucket") {
      res.writeHead(404, { "content-type": "application/xml" });
      res.end(
        "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>",
      );
      return;
    }
    if (mode === "oversize") {
      res.writeHead(200, { "content-type": "image/png" });
      res.write(PNG);
      res.write(Buffer.alloc(PDF_LOGO_MAX_BYTES));
      await new Promise<void>((resolve) => {
        holdRelease = resolve;
        res.once("close", resolve);
      });
      if (!res.destroyed) res.end();
      return;
    }
    if (mode === "truncated") {
      res.writeHead(200, { "content-length": "100" });
      res.write(PNG);
      res.destroy();
      return;
    }
    if (mode === "mismatch") {
      res.writeHead(200, { "content-length": String(PNG.length + 10) });
      res.end(PNG);
      return;
    }
    if (mode === "slow" || mode === "hold") {
      if (mode === "hold") resolveArrived?.();
      await new Promise<void>((resolve) => {
        holdRelease = resolve;
        res.once("close", resolve);
      });
      if (!res.destroyed) {
        res.writeHead(200, { "content-length": String(PNG.length) });
        res.end(PNG);
      }
      return;
    }
    res.writeHead(200, { "content-length": String(PNG.length), "content-type": "image/png" });
    res.end(PNG);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  logos = new S3PdfLogos({
    endpoint: `http://127.0.0.1:${address.port}`,
    bucket: "logos-test",
    region: "us-east-1",
    accessKey: randomBytes(12).toString("hex"),
    secretKey: randomBytes(24).toString("hex"),
  });
});

afterAll(async () => {
  holdRelease?.();
  logos.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect([...allMethods]).toEqual(["GET"]);
});

beforeEach(() => {
  mode = "ok";
  status = 200;
  requests = [];
  serverAborted = new Promise<void>((resolve) => {
    resolveServerAborted = resolve;
  });
  arrived = new Promise<void>((resolve) => {
    resolveArrived = resolve;
  });
  holdRelease = undefined;
});

const idle = () => new AbortController().signal;

describe("S3PdfLogos", () => {
  it("fetches one canonical logo key with GET and returns its bytes", async () => {
    const bytes = await logos.get(CLINIC, KEY, idle(), 5_000);
    expect(bytes.equals(PNG)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.path).toContain(`/logos-test/${KEY}`);
  });

  it("refuses an invalid key before sending any request", async () => {
    await expect(logos.get(randomUUID(), KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_invalid_model",
    });
    await expect(
      logos.get(CLINIC, `clinic/${CLINIC}/invoice-pdfs/${LOGO_ID}/${LOGO_ID}`, idle(), 5_000),
    ).rejects.toMatchObject({ pdfCause: "pdf_invalid_model" });
    expect(requests).toHaveLength(0);
  });

  it("validates timeoutMs as a positive safe integer", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(logos.get(CLINIC, KEY, idle(), bad)).rejects.toBeInstanceOf(TypeError);
    }
    expect(requests).toHaveLength(0);
  });

  it("sends exactly one request on 500 (maxAttempts: 1) and classifies as unavailable", async () => {
    mode = "status";
    status = 500;
    const failure = await logos.get(CLINIC, KEY, idle(), 5_000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_store_unavailable");
    expect(requests).toHaveLength(1);
  });

  it.each([403, 404])("classifies HTTP %i as pdf_store_rejected without fallback", async (code) => {
    mode = "status";
    status = code;
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_store_rejected",
    });
    expect(requests).toHaveLength(1);
  });

  it("classifies a 404 naming NoSuchBucket as pdf_store_misconfigured (N)", async () => {
    mode = "no_such_bucket";
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_store_misconfigured",
    });
    expect(requests).toHaveLength(1);
  });

  it("rejects an empty body as pdf_invalid_model", async () => {
    mode = "empty";
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_invalid_model",
    });
  });

  it("destroys an oversize body stream and answers pdf_invalid_model", async () => {
    mode = "oversize";
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_invalid_model",
    });
    await serverAborted;
    holdRelease?.();
  });

  it("rejects truncated and Content-Length mismatched streams as pdf_store_unavailable", async () => {
    mode = "truncated";
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_store_unavailable",
    });
    mode = "mismatch";
    await expect(logos.get(CLINIC, KEY, idle(), 5_000)).rejects.toMatchObject({
      pdfCause: "pdf_store_unavailable",
    });
  });

  it("maps its own timeout cap to pdf_store_unavailable", async () => {
    mode = "slow";
    const failure = await logos.get(CLINIC, KEY, idle(), 80).catch((e: unknown) => e);
    holdRelease?.();
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_store_unavailable");
  });

  it("rethrows the job abort signal reason verbatim", async () => {
    mode = "hold";
    const control = new AbortController();
    const reason = new PdfCauseError("pdf_lease_lost");
    const pending = logos.get(CLINIC, KEY, control.signal, 5_000);
    await arrived;
    control.abort(reason);
    await expect(pending).rejects.toBe(reason);
    holdRelease?.();
  });

  it("classifies an unreachable store as pdf_store_unavailable", async () => {
    const unreachable = new S3PdfLogos({
      endpoint: "http://127.0.0.1:1",
      bucket: "logos-test",
      region: "us-east-1",
      accessKey: randomBytes(12).toString("hex"),
      secretKey: randomBytes(24).toString("hex"),
    });
    try {
      await expect(unreachable.get(CLINIC, KEY, idle(), 2_000)).rejects.toMatchObject({
        pdfCause: "pdf_store_unavailable",
      });
    } finally {
      unreachable.close();
    }
  });

  it("supports close() without throwing on an idle client", () => {
    const temp = new S3PdfLogos({
      endpoint: "http://127.0.0.1:1",
      bucket: "logos-test",
      region: "us-east-1",
      accessKey: randomBytes(12).toString("hex"),
      secretKey: randomBytes(24).toString("hex"),
    });
    expect(() => temp.close()).not.toThrow();
  });
});
