/**
 * Child-process fixture for P22 interop tests.
 *
 * Reads JSON configuration and synthetic PDF bytes (base64) from stdin so no
 * credentials, keys, or document bytes ever appear in argv, logs, or repo files.
 * Loads only the compiled worker `S3PdfBlobs` writer and `@eyadex/secrets`.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workerDist = resolve(here, "../../../dist");

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function sealPdf(SealedFile, cipher, clinicId, ref, pdfBytes, signal) {
  const sealed = await SealedFile.create(cipher, clinicId, ref);
  try {
    await sealed.append(pdfBytes, signal);
    await sealed.finish(signal);
    return sealed;
  } catch (error) {
    await sealed.dispose();
    throw error;
  }
}

async function main() {
  const input = await readStdin();
  const { S3PdfBlobs } = await import(
    pathToFileURL(resolve(workerDist, "shared/blob/s3-pdf-blobs.js")).href
  );
  const { SealedFile, FieldCipher } = await import("@eyadex/secrets");

  const keyBytes = Buffer.from(input.masterKeyBase64, "base64");
  const cipher = new FieldCipher(new Map([[input.keyVersion, keyBytes]]), input.keyVersion);
  const pdfBytes = Buffer.from(input.pdfBase64, "base64");
  const ref = {
    table: "invoice_pdf_upload_attempts",
    column: "content",
    rowId: `${input.jobId}/${input.uploadId}`,
  };
  const key = `clinic/${input.clinicId}/invoice-pdfs/${input.jobId}/${input.uploadId}`;
  const signal = new AbortController().signal;

  const store = new S3PdfBlobs({
    endpoint: input.endpoint,
    bucket: input.bucket,
    region: input.region,
    accessKey: input.accessKey,
    secretKey: input.secretKey,
  });

  const first = await sealPdf(SealedFile, cipher, input.clinicId, ref, pdfBytes, signal);
  let second;
  try {
    await store.put(key, first, signal);
    const storedLength = first.storedLength;

    second = await sealPdf(SealedFile, cipher, input.clinicId, ref, pdfBytes, signal);
    let secondPutFailed = false;
    let secondPutStatus = null;
    try {
      await store.put(key, second, signal);
    } catch (error) {
      secondPutFailed = true;
      secondPutStatus = error?.cause?.$metadata?.httpStatusCode ?? null;
    }

    process.stdout.write(
      JSON.stringify({
        key,
        storedLength,
        secondPutFailed,
        secondPutStatus,
      }),
    );
  } finally {
    await second?.dispose();
    await first.dispose();
    store.close();
  }
}

main().catch((error) => {
  process.stderr.write(
    JSON.stringify({ error: error instanceof Error ? error.message : "writer_failed" }),
  );
  process.exitCode = 1;
});
