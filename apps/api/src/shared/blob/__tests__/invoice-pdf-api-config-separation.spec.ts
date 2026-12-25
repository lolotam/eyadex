import { describe, expect, it } from "vitest";

import { readInvoicePdfApiConfig } from "../invoice-pdf-api-config.ts";
import { envWith, expectApiConfigError } from "./invoice-pdf-api-config-fixture.ts";

const expectConfigError = (
  env: NodeJS.ProcessEnv,
  expectedVariables: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
) =>
  expectApiConfigError(() => readInvoicePdfApiConfig(env), expectedVariables, forbiddenSubstrings);

describe("readInvoicePdfApiConfig — P21 peer separation", () => {
  it("refuses access key equal to MEDICAL_BLOB_S3_ACCESS_KEY before export key or pair", () => {
    expectConfigError(
      envWith({
        MEDICAL_BLOB_S3_ACCESS_KEY: "pdf-reader-synthetic",
        FINANCE_EXPORT_BLOB_S3_ACCESS_KEY: "pdf-reader-synthetic",
        FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://pdf-read.example.test",
        FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
      }),
      ["INVOICE_PDF_READ_S3_ACCESS_KEY", "MEDICAL_BLOB_S3_ACCESS_KEY"],
      ["pdf-reader-synthetic"],
    );
  });

  it("refuses access key equal to FINANCE_EXPORT_BLOB_S3_ACCESS_KEY even alone", () => {
    expectConfigError(
      envWith({ FINANCE_EXPORT_BLOB_S3_ACCESS_KEY: "pdf-reader-synthetic" }),
      ["INVOICE_PDF_READ_S3_ACCESS_KEY", "FINANCE_EXPORT_BLOB_S3_ACCESS_KEY"],
      ["pdf-reader-synthetic"],
    );
  });

  it("checks export access key collision before an invalid medical peer pair", () => {
    expectConfigError(
      envWith({
        FINANCE_EXPORT_BLOB_S3_ACCESS_KEY: "pdf-reader-synthetic",
        MEDICAL_BLOB_S3_ENDPOINT: "not-a-url",
        MEDICAL_BLOB_S3_BUCKET: "eyadex-medical-blobs",
      }),
      ["INVOICE_PDF_READ_S3_ACCESS_KEY", "FINANCE_EXPORT_BLOB_S3_ACCESS_KEY"],
      ["pdf-reader-synthetic"],
    );
  });

  it("never trims access keys when comparing against peer keys", () => {
    expect(
      readInvoicePdfApiConfig(
        envWith({
          MEDICAL_BLOB_S3_ACCESS_KEY: " pdf-reader-synthetic ",
          FINANCE_EXPORT_BLOB_S3_ACCESS_KEY: "pdf-reader-synthetic\t",
        }),
      ),
    ).not.toBeNull();
  });

  it("refuses canonical (origin, bucket) equality, reporting medical before export", () => {
    expectConfigError(
      envWith({
        MEDICAL_BLOB_S3_ENDPOINT: "HTTPS://PDF-READ.EXAMPLE.TEST:443/",
        MEDICAL_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
        FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://pdf-read.example.test/",
        FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
      }),
      ["INVOICE_PDF_READ_S3_BUCKET", "MEDICAL_BLOB_S3_BUCKET"],
    );
    expectConfigError(
      envWith({
        FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://pdf-read.example.test/",
        FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
      }),
      ["INVOICE_PDF_READ_S3_BUCKET", "FINANCE_EXPORT_BLOB_S3_BUCKET"],
    );
  });

  it("allows same origin with different bucket, or same bucket at different origin", () => {
    expect(
      readInvoicePdfApiConfig(
        envWith({
          MEDICAL_BLOB_S3_ENDPOINT: "https://pdf-read.example.test",
          MEDICAL_BLOB_S3_BUCKET: "eyadex-medical-blobs",
          FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://exports.example.test",
          FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
        }),
      ),
    ).not.toBeNull();
  });

  it("compares peer bucket text exactly and does not validate unrelated peer bucket shape", () => {
    expect(
      readInvoicePdfApiConfig(
        envWith({
          MEDICAL_BLOB_S3_ENDPOINT: "https://pdf-read.example.test",
          MEDICAL_BLOB_S3_BUCKET: "EYADEX-INVOICE-PDFS",
          FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://exports.example.test",
          FINANCE_EXPORT_BLOB_S3_BUCKET: "NOT_A_VALID_BUCKET!",
        }),
      ),
    ).not.toBeNull();
  });

  it("never treats equal peer secret keys or regions as a collision", () => {
    expect(
      readInvoicePdfApiConfig(
        envWith({
          MEDICAL_BLOB_S3_ENDPOINT: "https://medical.example.test",
          MEDICAL_BLOB_S3_BUCKET: "eyadex-medical-blobs",
          MEDICAL_BLOB_S3_REGION: "me-central-1",
          MEDICAL_BLOB_S3_SECRET_KEY: "pdf-reader-secret-synthetic",
          FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://exports.example.test",
          FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-export-blobs",
          FINANCE_EXPORT_BLOB_S3_REGION: "me-central-1",
          FINANCE_EXPORT_BLOB_S3_SECRET_KEY: "pdf-reader-secret-synthetic",
        }),
      ),
    ).not.toBeNull();
  });

  it("applies partial-peer rule: ignores single-piece peer, rejects unparsable paired endpoint", () => {
    expect(
      readInvoicePdfApiConfig(
        envWith({
          MEDICAL_BLOB_S3_ENDPOINT: "not-a-url",
          MEDICAL_BLOB_S3_BUCKET: "",
          FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-invoice-pdfs",
        }),
      ),
    ).not.toBeNull();

    expectConfigError(
      envWith({
        MEDICAL_BLOB_S3_ENDPOINT: "not-a-url",
        MEDICAL_BLOB_S3_BUCKET: "eyadex-medical-blobs",
      }),
      ["MEDICAL_BLOB_S3_ENDPOINT"],
    );
    expectConfigError(
      envWith({
        FINANCE_EXPORT_BLOB_S3_ENDPOINT: "https://exports.example.test/extra-path",
        FINANCE_EXPORT_BLOB_S3_BUCKET: "eyadex-exports",
      }),
      ["FINANCE_EXPORT_BLOB_S3_ENDPOINT"],
    );
  });

  it("never inspects worker PDF blob or logo variables when enabled", () => {
    const env = envWith();
    for (const key of [
      "INVOICE_PDF_BLOB_S3_ENDPOINT",
      "INVOICE_PDF_BLOB_S3_BUCKET",
      "INVOICE_PDF_BLOB_S3_ACCESS_KEY",
      "INVOICE_PDF_BLOB_S3_SECRET_KEY",
      "INVOICE_PDF_LOGO_S3_ENDPOINT",
      "INVOICE_PDF_LOGO_S3_BUCKET",
    ]) {
      Object.defineProperty(env, key, {
        enumerable: true,
        get() {
          throw new Error(`unexpected read of worker variable ${key}`);
        },
      });
    }
    expect(readInvoicePdfApiConfig(env)).not.toBeNull();
  });
});
