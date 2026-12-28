import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { FieldCipher, SealedFile } from "@eyadex/secrets";

import { PDF_ARTIFACT_MAX_PLAIN_BYTES } from "./pdf-artifact.ts";
import { pdfSealRef } from "./pdf-seal-ref.ts";

const CLINIC = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e7f";
const JOB = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f80";
const UPLOAD = "0192f3a3-8d4e-9f60-ab32-4c5d6e7f8091";

async function sealBytes(
  cipher: FieldCipher,
  clinicId: string,
  jobId: string,
  uploadId: string,
  input: Uint8Array,
): Promise<{ ciphertext: Buffer; plainLength: number; storedLength: number }> {
  const signal = new AbortController().signal;
  const sealed = await SealedFile.create(cipher, clinicId, pdfSealRef(jobId, uploadId));
  try {
    await sealed.append(input, signal);
    await sealed.finish();
    const chunks: Buffer[] = [];
    for await (const chunk of sealed.ciphertext()) {
      chunks.push(Buffer.from(chunk));
    }
    return {
      ciphertext: Buffer.concat(chunks),
      plainLength: sealed.plainLength,
      storedLength: sealed.storedLength,
    };
  } finally {
    await sealed.dispose();
  }
}

async function receivePlaintext(
  cipher: FieldCipher,
  clinicId: string,
  jobId: string,
  uploadId: string,
  ciphertext: Buffer,
): Promise<Buffer> {
  const signal = new AbortController().signal;
  const received = await SealedFile.receive(
    Readable.from([ciphertext]),
    cipher,
    clinicId,
    pdfSealRef(jobId, uploadId),
    signal,
  );
  try {
    await received.verify(signal);
    const chunks: Buffer[] = [];
    for await (const chunk of received.plaintext(signal)) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    await received.dispose();
  }
}

describe("pdfSealRef", () => {
  it("builds the ADR-0040 FieldRef for canonical lowercase UUIDs", () => {
    expect(pdfSealRef(JOB, UPLOAD)).toEqual({
      table: "invoice_pdf_upload_attempts",
      column: "content",
      rowId: `${JOB}/${UPLOAD}`,
    });
  });

  it.each([
    ["not-a-uuid", UPLOAD],
    [JOB, "not-a-uuid"],
    [JOB.toUpperCase(), UPLOAD],
    [JOB, UPLOAD.toUpperCase()],
    ["", UPLOAD],
  ])("rejects invalid identifiers (%s, %s) with TypeError", (jobId, uploadId) => {
    expect(() => pdfSealRef(jobId, uploadId)).toThrow(TypeError);
  });
});

describe("ADR-0040 artifact sealing interoperability", () => {
  it("round-trips 1 byte and 5 MiB through SealedFile.receive, verify and plaintext", async () => {
    const cipher = new FieldCipher(new Map([[1, randomBytes(32)]]), 1);
    const previousTmp = process.env["TMPDIR"];
    const isolatedTmp = await mkdtemp(join(tmpdir(), "eyadex-seal-test-"));
    process.env["TMPDIR"] = isolatedTmp;
    try {
      for (const size of [1, PDF_ARTIFACT_MAX_PLAIN_BYTES]) {
        const input = randomBytes(size);
        const sealed = await sealBytes(cipher, CLINIC, JOB, UPLOAD, input);
        expect(sealed.plainLength).toBe(size);
        expect(sealed.storedLength).toBe(sealed.ciphertext.length);
        expect(sealed.ciphertext.subarray(0, 8).toString("ascii")).toBe("EYADEXE1");
        const output = await receivePlaintext(cipher, CLINIC, JOB, UPLOAD, sealed.ciphertext);
        expect(output.equals(input)).toBe(true);
      }

      const leftover = (await readdir(isolatedTmp)).filter((name) =>
        name.startsWith("eyadex-sealed-"),
      );
      expect(leftover).toEqual([]);
    } finally {
      if (previousTmp === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmp;
      await rm(isolatedTmp, { recursive: true, force: true });
    }
  });

  it("rejects wrong clinic, job, upload, truncation and single-byte corruption", async () => {
    const cipher = new FieldCipher(new Map([[1, randomBytes(32)]]), 1);
    const input = Buffer.from("%PDF-1.7 synthetic artifact payload");
    const { ciphertext } = await sealBytes(cipher, CLINIC, JOB, UPLOAD, input);

    await expect(receivePlaintext(cipher, randomUUID(), JOB, UPLOAD, ciphertext)).rejects.toThrow();
    await expect(
      receivePlaintext(cipher, CLINIC, randomUUID(), UPLOAD, ciphertext),
    ).rejects.toThrow();
    await expect(receivePlaintext(cipher, CLINIC, JOB, randomUUID(), ciphertext)).rejects.toThrow();
    await expect(
      receivePlaintext(cipher, CLINIC, JOB, UPLOAD, ciphertext.subarray(0, ciphertext.length - 1)),
    ).rejects.toThrow();

    const corrupted = Buffer.from(ciphertext);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    await expect(receivePlaintext(cipher, CLINIC, JOB, UPLOAD, corrupted)).rejects.toThrow();
  });

  it("opens both version 1 and version 2 artifacts with a rotated key ring", async () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const v1Cipher = new FieldCipher(new Map([[1, key1]]), 1);
    const v2Cipher = new FieldCipher(
      new Map([
        [1, key1],
        [2, key2],
      ]),
      2,
    );
    const input1 = Buffer.from("synthetic-v1-pdf");
    const input2 = Buffer.from("synthetic-v2-pdf");
    const sealed1 = await sealBytes(v1Cipher, CLINIC, JOB, UPLOAD, input1);
    const sealed2 = await sealBytes(v2Cipher, CLINIC, JOB, UPLOAD, input2);

    expect(
      (await receivePlaintext(v2Cipher, CLINIC, JOB, UPLOAD, sealed1.ciphertext)).equals(input1),
    ).toBe(true);
    expect(
      (await receivePlaintext(v2Cipher, CLINIC, JOB, UPLOAD, sealed2.ciphertext)).equals(input2),
    ).toBe(true);
  });
});
