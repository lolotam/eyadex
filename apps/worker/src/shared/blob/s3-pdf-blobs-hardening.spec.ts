import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ConfigurationError } from "@eyadex/observability";

import { PdfCauseError } from "../../invoice-pdfs/domain/pdf-artifact.ts";
import { S3PdfBlobs } from "./s3-pdf-blobs.ts";

let server: Server;
let store: S3PdfBlobs;
let mode: "ok" | "500" | "reset" | "no_such_bucket" | "hold" | "head_404_probe" = "ok";
let probeStatus = 200;
let probeBody = "";
let probeHold = false;
let methods: string[] = [];
let holdRelease: (() => void) | undefined;
let arrived: (() => void) | undefined;

const key = `clinic/${randomUUID()}/invoice-pdfs/${randomUUID()}/${randomUUID()}`;
const idle = () => new AbortController().signal;

const sample = () => ({
  storedLength: 6,
  ciphertext: () => Readable.from([Buffer.from("sample")]),
});

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const method = req.method!;
    methods.push(method);
    const isVersioning = new URL(req.url!, "http://storage.test").searchParams.has("versioning");
    if (mode === "reset") {
      req.socket.destroy();
      return;
    }
    if (mode === "no_such_bucket") {
      res.writeHead(404, { "content-type": "application/xml" });
      res.end(
        "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>",
      );
      return;
    }
    if (mode === "head_404_probe") {
      if (method === "HEAD") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (isVersioning) {
        if (probeHold) {
          arrived?.();
          await new Promise<void>((resolve) => {
            holdRelease = resolve;
            res.once("close", resolve);
          });
          if (res.destroyed) return;
        }
        res.writeHead(probeStatus, { "content-type": "application/xml" });
        res.end(probeBody);
        return;
      }
    }
    if (mode === "500") {
      req.resume();
      res.writeHead(500);
      res.end();
      return;
    }
    if (mode === "hold") {
      arrived?.();
      await new Promise<void>((resolve) => {
        holdRelease = resolve;
        res.once("close", resolve);
      });
      if (!res.destroyed) {
        res.writeHead(200);
        res.end();
      }
      return;
    }
    req.resume();
    req.once("end", () => {
      res.writeHead(200);
      res.end();
    });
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
  holdRelease?.();
  store.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mode = "ok";
  probeStatus = 200;
  probeBody = "";
  probeHold = false;
  methods = [];
  holdRelease = undefined;
  arrived = undefined;
});

describe("S3PdfBlobs P4b-3b hardening", () => {
  it("sends exactly one wire PUT on HTTP 500 (maxAttempts: 1)", async () => {
    mode = "500";
    await expect(store.put(key, sample(), idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_unavailable",
    });
    expect(methods.filter((m) => m === "PUT")).toHaveLength(1);
  });

  it("sends exactly one wire PUT on a reset connection (maxAttempts: 1)", async () => {
    mode = "reset";
    await expect(store.put(key, sample(), idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_unavailable",
    });
    expect(methods.filter((m) => m === "PUT")).toHaveLength(1);
  });

  it("maps NoSuchBucket to pdf_store_misconfigured on put, exists and delete", async () => {
    mode = "no_such_bucket";
    await expect(store.put(key, sample(), idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_misconfigured",
    });
    await expect(store.exists(key, idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_misconfigured",
    });
    await expect(store.delete(key, idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_misconfigured",
    });
  });

  it("confirms the bucket on HEAD 404 before answering false (L)", async () => {
    mode = "head_404_probe";
    probeStatus = 200;
    await expect(store.exists(key, idle())).resolves.toBe(false);
    expect(methods).toEqual(["HEAD", "GET"]);

    methods = [];
    probeStatus = 404;
    probeBody =
      "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>";
    await expect(store.exists(key, idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_misconfigured",
    });
    expect(methods).toEqual(["HEAD", "GET"]);

    methods = [];
    probeStatus = 404;
    probeBody = "";
    await expect(store.exists(key, idle())).resolves.toBe(false);
    expect(methods).toEqual(["HEAD", "GET"]);

    methods = [];
    probeStatus = 403;
    await expect(store.exists(key, idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_rejected",
    });
    expect(methods).toEqual(["HEAD", "GET"]);

    methods = [];
    probeStatus = 500;
    await expect(store.exists(key, idle())).rejects.toMatchObject({
      pdfCause: "pdf_store_unavailable",
    });
    expect(methods).toEqual(["HEAD", "GET"]);

    methods = [];
    probeStatus = 200;
    probeHold = true;
    const mid = new AbortController();
    const midReason = new PdfCauseError("pdf_lease_aborted");
    const hit = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const pending = store.exists(key, mid.signal);
    await hit;
    mid.abort(midReason);
    await expect(pending).rejects.toBe(midReason);
    expect(methods).toEqual(["HEAD", "GET"]);
    holdRelease?.();

    methods = [];
    mode = "ok";
    await expect(store.exists(key, idle())).resolves.toBe(true);
    expect(methods).toEqual(["HEAD"]);
  });

  it("rethrows caller signal.reason verbatim on delete, exists and verifyBucket", async () => {
    const preAborted = new AbortController();
    const reason = new PdfCauseError("pdf_lease_aborted");
    preAborted.abort(reason);

    await expect(store.delete(key, preAborted.signal)).rejects.toBe(reason);
    await expect(store.exists(key, preAborted.signal)).rejects.toBe(reason);
    await expect(store.verifyBucket(preAborted.signal)).rejects.toBe(reason);

    mode = "hold";
    const mid = new AbortController();
    const midReason = new PdfCauseError("pdf_lease_lost");
    const hit = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const pending = store.exists(key, mid.signal);
    await hit;
    mid.abort(midReason);
    await expect(pending).rejects.toBe(midReason);
    holdRelease?.();
  });

  it("still throws ConfigurationError when verifyBucket is denied without caller abort", async () => {
    mode = "500";
    await expect(store.verifyBucket(idle())).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("awaits body stream close before put settles on success and failure", async () => {
    for (const targetMode of ["ok", "500"] as const) {
      mode = targetMode;
      let closed = false;
      const body = new Readable({
        read() {
          this.push(Buffer.from("sample"));
          this.push(null);
        },
        destroy(error, callback) {
          setTimeout(() => {
            closed = true;
            callback(error);
          }, 30);
        },
      });
      await store.put(key, { storedLength: 6, ciphertext: () => body }, idle()).catch(() => {});
      expect(closed).toBe(true);
    }
  });
});
