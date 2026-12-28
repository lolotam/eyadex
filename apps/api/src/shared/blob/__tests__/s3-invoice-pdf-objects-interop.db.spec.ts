import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FieldCipher } from "@eyadex/secrets";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { readInvoicePdf } from "../../../modules/billing/use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import { S3InvoicePdfObjects } from "../s3-invoice-pdf-objects.ts";
import { LoopbackS3Store } from "./s3-invoice-pdf-objects-fixture.ts";

const here = dirname(fileURLToPath(import.meta.url));
const writerScript = resolve(
  here,
  "../../../../../worker/src/invoice-pdfs/__tests__/pdf-store-writer.mjs",
);

interface WriterResult {
  readonly key: string;
  readonly storedLength: number;
  readonly secondPutFailed: boolean;
  readonly secondPutStatus: number | null;
}

function runWorkerWriter(payload: Record<string, unknown>, workTmp: string): Promise<WriterResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [writerScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: workTmp },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk) => out.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => err.push(Buffer.from(chunk)));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`writer exited ${code}: ${Buffer.concat(err).toString("utf8")}`));
        return;
      }
      resolvePromise(JSON.parse(Buffer.concat(out).toString("utf8")) as WriterResult);
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function containsBytesInDir(dir: string, needle: Buffer): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && containsBytesInDir(full, needle)) return true;
    if (entry.isFile() && readFileSync(full).includes(needle)) return true;
  }
  return false;
}

describe("S3InvoicePdfObjects — P22 worker writer to API reader interop", () => {
  const store = new LoopbackS3Store();
  let adapter: S3InvoicePdfObjects;
  let workTmp = "";

  beforeAll(async () => {
    await store.start();
  });

  afterAll(async () => {
    await store.stop();
  });

  beforeEach(() => {
    store.reset();
    store.objects.clear();
    workTmp = mkdtempSync(join(tmpdir(), "eyadex-d-interop-"));
    adapter = new S3InvoicePdfObjects(store.readerConfig());
  });

  afterEach(() => {
    adapter.close();
    rmSync(workTmp, { recursive: true, force: true });
  });

  it("writes via compiled worker S3PdfBlobs.put, refuses second PUT with 412, and reads exact PDF bytes via C1 reader", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const keyVersion = 1;
    const masterKey = randomBytes(32);
    const pdfMarker = Buffer.from("synthetic-invoice-pdf-plaintext-canary", "utf8");
    const pdfBytes = Buffer.concat([
      Buffer.from("%PDF-1.7\n% "),
      pdfMarker,
      Buffer.from("\n%%EOF\n"),
    ]);

    let firstPutBytes: Buffer | undefined;
    const prevOverride = store.override;
    store.override = async (req, res, recorded) => {
      if (recorded.principal === "writer" && recorded.operation === "PutObject" && !firstPutBytes) {
        const key = recorded.pathname.slice(`/${store.bucket}/`.length);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        firstPutBytes = Buffer.concat(chunks);
        store.objects.set(key, {
          bytes: firstPutBytes,
          contentLength: firstPutBytes.byteLength,
          contentType: recorded.contentType ?? "application/octet-stream",
        });
        res.writeHead(200, { etag: '"first-etag"' });
        res.end();
        return true;
      }
      return prevOverride ? prevOverride(req, res, recorded) : false;
    };

    const written = await runWorkerWriter(
      {
        clinicId,
        jobId,
        uploadId,
        keyVersion,
        masterKeyBase64: masterKey.toString("base64"),
        pdfBase64: pdfBytes.toString("base64"),
        ...store.writerConfig(),
      },
      workTmp,
    );

    expect(written.secondPutFailed).toBe(true);
    expect(written.secondPutStatus).toBe(412);
    expect(written.key).toBe(`clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`);
    const stored = store.objects.get(written.key);
    expect(stored).toBeDefined();
    expect(firstPutBytes).toBeDefined();
    expect(stored!.bytes.equals(firstPutBytes!)).toBe(true);
    expect(stored!.bytes.byteLength).toBe(written.storedLength);
    expect(stored!.bytes.includes(pdfMarker)).toBe(false);
    expect(containsBytesInDir(workTmp, pdfMarker)).toBe(false);
    expect(readdirSync(workTmp)).toEqual([]);

    const cipher = new FieldCipher(new Map([[keyVersion, masterKey]]), keyVersion);
    const opened = await readInvoicePdf(
      { objects: adapter, cipher },
      {
        clinicId,
        jobId,
        uploadId,
        storageKey: written.key,
        cipherKeyVersion: keyVersion,
        byteLength: pdfBytes.byteLength,
      },
      new AbortController().signal,
    );
    expect(opened.equals(pdfBytes)).toBe(true);

    const writerOps = store.requests
      .filter((r) => r.principal === "writer")
      .map((r) => r.operation);
    expect(writerOps).toEqual(["PutObject", "PutObject"]);
    const readerOps = store.requests
      .filter((r) => r.principal === "reader")
      .map((r) => r.operation);
    expect(readerOps).toEqual(["GetObject"]);
  });
});
