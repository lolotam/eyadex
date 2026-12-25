import { describe, expect, it } from "vitest";

import { readInvoicePdfApiConfig } from "../invoice-pdf-api-config.ts";
import { envWith, expectApiConfigError } from "./invoice-pdf-api-config-fixture.ts";

const READER_KEYS = [
  "INVOICE_PDF_READ_S3_ENDPOINT",
  "INVOICE_PDF_READ_S3_BUCKET",
  "INVOICE_PDF_READ_S3_REGION",
  "INVOICE_PDF_READ_S3_ACCESS_KEY",
  "INVOICE_PDF_READ_S3_SECRET_KEY",
] as const;

const EXTRA_KEYS = [
  "INVOICE_PDF_RENDERER_REVISION",
  ...READER_KEYS,
  "MEDICAL_BLOB_S3_ENDPOINT",
  "MEDICAL_BLOB_S3_BUCKET",
  "MEDICAL_BLOB_S3_ACCESS_KEY",
  "FINANCE_EXPORT_BLOB_S3_ENDPOINT",
  "FINANCE_EXPORT_BLOB_S3_BUCKET",
  "FINANCE_EXPORT_BLOB_S3_ACCESS_KEY",
  "INVOICE_PDF_BLOB_S3_ENDPOINT",
  "INVOICE_PDF_LOGO_S3_ENDPOINT",
] as const;

const expectConfigError = (
  env: NodeJS.ProcessEnv,
  expectedVariables: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
) =>
  expectApiConfigError(() => readInvoicePdfApiConfig(env), expectedVariables, forbiddenSubstrings);

describe("readInvoicePdfApiConfig — P21 switch", () => {
  it.each<[string, unknown]>([
    ["absent", undefined],
    ["empty string", ""],
    ["literal false", "false"],
  ])("returns null when INVOICE_PDFS_ENABLED is %s without reading any other key", (_label, v) => {
    const env: Record<string, unknown> = {};
    if (v !== undefined) env["INVOICE_PDFS_ENABLED"] = v;
    for (const key of EXTRA_KEYS) {
      Object.defineProperty(env, key, {
        enumerable: true,
        get() {
          throw new Error(`unexpected read of ${key}`);
        },
      });
    }
    expect(readInvoicePdfApiConfig(env as NodeJS.ProcessEnv)).toBeNull();
  });

  it.each<[string, unknown]>([
    ["uppercase TRUE", "TRUE"],
    ["mixed True", "True"],
    ["leading space", " true"],
    ["trailing space", "true "],
    ["numeric 1", "1"],
    ["numeric 0", "0"],
    ["yes", "yes"],
    ["uppercase FALSE", "FALSE"],
    ["whitespace false", " false "],
    ["boolean true", true],
    ["boolean false", false],
    ["number 1", 1],
  ])("rejects invalid switch %s naming INVOICE_PDFS_ENABLED alone", (_label, value) => {
    expectConfigError(
      envWith({ INVOICE_PDFS_ENABLED: value }),
      ["INVOICE_PDFS_ENABLED"],
      [String(value).trim() || "whitespace"],
    );
  });

  it("throws a fresh ConfigurationError instance on each invalid switch failure", () => {
    const first = expectConfigError(envWith({ INVOICE_PDFS_ENABLED: "TRUE" }), [
      "INVOICE_PDFS_ENABLED",
    ]);
    const second = expectConfigError(envWith({ INVOICE_PDFS_ENABLED: "TRUE" }), [
      "INVOICE_PDFS_ENABLED",
    ]);
    expect(second).not.toBe(first);
  });

  it("returns config preserving revision, endpoint and credentials verbatim", () => {
    const accessKey = "  padded-reader-key  ";
    const secretKey = "  padded-reader-secret  ";
    const endpoint = "HTTPS://PDF-READ.EXAMPLE.TEST:443/";
    const config = readInvoicePdfApiConfig(
      envWith({
        INVOICE_PDF_READ_S3_ENDPOINT: endpoint,
        INVOICE_PDF_READ_S3_ACCESS_KEY: accessKey,
        INVOICE_PDF_READ_S3_SECRET_KEY: secretKey,
      }),
    );
    expect(config).toEqual({
      rendererRevision: "typst-v1",
      read: {
        endpoint,
        bucket: "eyadex-invoice-pdfs",
        region: "me-central-1",
        accessKey,
        secretKey,
      },
    });
  });

  it("accepts an http origin endpoint", () => {
    const config = readInvoicePdfApiConfig(
      envWith({ INVOICE_PDF_READ_S3_ENDPOINT: "http://127.0.0.1:9000" }),
    );
    expect(config?.read.endpoint).toBe("http://127.0.0.1:9000");
  });
});

describe("readInvoicePdfApiConfig — P21 revision", () => {
  it.each([
    ["single char", "a"],
    ["underscore and dot", "typst_v1.2-rc"],
    ["max 196 chars", "R".repeat(196)],
  ])("accepts valid revision %s", (_label, revision) => {
    const config = readInvoicePdfApiConfig(envWith({ INVOICE_PDF_RENDERER_REVISION: revision }));
    expect(config?.rendererRevision).toBe(revision);
  });

  it.each<[string, unknown]>([
    ["absent", undefined],
    ["empty", ""],
    ["197 chars", "R".repeat(197)],
    ["250 chars (worker max, above API release bound)", "R".repeat(250)],
    ["whitespace", "typst v1"],
    ["leading space", " typst-v1"],
    ["trailing newline", "typst-v1\n"],
    ["colon", "typst:v1"],
    ["slash", "typst/v1"],
    ["non-string", 42],
  ])("rejects invalid revision %s naming INVOICE_PDF_RENDERER_REVISION alone", (_label, value) => {
    expectConfigError(envWith({ INVOICE_PDF_RENDERER_REVISION: value }), [
      "INVOICE_PDF_RENDERER_REVISION",
    ]);
  });

  it("reports revision failure alone before reader store errors", () => {
    expectConfigError({ INVOICE_PDFS_ENABLED: "true", INVOICE_PDF_RENDERER_REVISION: "bad:rev" }, [
      "INVOICE_PDF_RENDERER_REVISION",
    ]);
  });
});

describe("readInvoicePdfApiConfig — P21 reader S3 fields", () => {
  it("reports all five missing reader variables in exact table order", () => {
    expectConfigError(
      { INVOICE_PDFS_ENABLED: "true", INVOICE_PDF_RENDERER_REVISION: "typst-v1" },
      READER_KEYS,
    );
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["empty", ""],
    ["unparsable", "not-a-url"],
    ["ftp scheme", "ftp://pdf-read.example.test"],
    ["user without password", "https://user@pdf-read.example.test"],
    ["embedded credentials", "https://user:pass@pdf-read.example.test"],
    ["pathname", "https://pdf-read.example.test/sub"],
    ["query", "https://pdf-read.example.test?foo=bar"],
    ["hash", "https://pdf-read.example.test#frag"],
    ["non-string", 123],
  ])("rejects invalid endpoint: %s", (_label, value) => {
    expectConfigError(envWith({ INVOICE_PDF_READ_S3_ENDPOINT: value }), [
      "INVOICE_PDF_READ_S3_ENDPOINT",
    ]);
  });

  it.each([
    ["min 3 chars", "abc"],
    ["max 63 chars", "a".repeat(63)],
  ])("accepts valid bucket length %s", (_label, bucket) => {
    const config = readInvoicePdfApiConfig(envWith({ INVOICE_PDF_READ_S3_BUCKET: bucket }));
    expect(config?.read.bucket).toBe(bucket);
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["empty", ""],
    ["too short", "ab"],
    ["too long", "a".repeat(64)],
    ["uppercase", "Eyadex-Pdfs"],
    ["underscore", "eyadex_pdfs"],
    ["leading hyphen", "-eyadex-pdfs"],
    ["trailing dot", "eyadex-pdfs."],
  ])("rejects invalid bucket: %s", (_label, value) => {
    expectConfigError(envWith({ INVOICE_PDF_READ_S3_BUCKET: value }), [
      "INVOICE_PDF_READ_S3_BUCKET",
    ]);
  });

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["empty", ""],
    ["uppercase", "US-EAST-1"],
    ["underscore", "us_east_1"],
    ["space", "us east-1"],
  ])("rejects invalid explicit region (no default): %s", (_label, value) => {
    expectConfigError(envWith({ INVOICE_PDF_READ_S3_REGION: value }), [
      "INVOICE_PDF_READ_S3_REGION",
    ]);
  });

  it.each<[string, string]>([
    ["ACCESS_KEY", "INVOICE_PDF_READ_S3_ACCESS_KEY"],
    ["SECRET_KEY", "INVOICE_PDF_READ_S3_SECRET_KEY"],
  ])("rejects blank or whitespace-only %s", (_label, key) => {
    expectConfigError(envWith({ [key]: "" }), [key]);
    expectConfigError(envWith({ [key]: "   \t\n  " }), [key]);
    expectConfigError(envWith({ [key]: undefined }), [key]);
  });

  it("reports multiple invalid reader fields in table order without repeats", () => {
    expectConfigError(
      envWith({
        INVOICE_PDF_READ_S3_SECRET_KEY: "   ",
        INVOICE_PDF_READ_S3_ENDPOINT: "https://bad.example.test/path",
        INVOICE_PDF_READ_S3_REGION: "BAD",
      }),
      [
        "INVOICE_PDF_READ_S3_ENDPOINT",
        "INVOICE_PDF_READ_S3_REGION",
        "INVOICE_PDF_READ_S3_SECRET_KEY",
      ],
    );
  });
});
