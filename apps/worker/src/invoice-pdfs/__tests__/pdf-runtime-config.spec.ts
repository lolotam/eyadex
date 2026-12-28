import { describe, expect, it } from "vitest";
import { ConfigurationError } from "@eyadex/observability";

import { readPdfRuntimeConfig } from "../pdf-runtime-config.ts";
import { assertSamePdfDatabase } from "../persistence/pg-pdf-prerequisites.ts";
import { SYNTHETIC_KEY_V1, validPdfDatabaseUrls, validPdfEnv } from "./pdf-runtime-fixtures.ts";

function expectConfigError(
  fn: () => unknown,
  expectedVars: readonly string[],
  forbidden: string[],
) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigurationError);
  const err = caught as ConfigurationError;
  expect(err.variables).toEqual(expectedVars);
  for (const secret of forbidden) {
    expect(err.message).not.toContain(secret);
  }
}

describe("readPdfRuntimeConfig", () => {
  it("A1.1 returns null when INVOICE_PDFS_ENABLED is missing, empty, or false regardless of other vars", () => {
    for (const value of [undefined, "", "false"]) {
      const env: NodeJS.ProcessEnv = {
        INVOICE_PDF_BLOB_S3_ENDPOINT: "not-a-url",
        MEDICAL_KEY_VERSION: "bad",
      };
      if (value !== undefined) env["INVOICE_PDFS_ENABLED"] = value;
      expect(readPdfRuntimeConfig(env)).toBeNull();
    }
  });

  it("A1.2 rejects non-canonical INVOICE_PDFS_ENABLED values without leaking them", () => {
    const badValues: unknown[] = ["TRUE", "False", "0", "1", " true", "true ", "yes", 1, true];
    for (const value of badValues) {
      const env = validPdfEnv();
      (env as Record<string, unknown>)["INVOICE_PDFS_ENABLED"] = value;
      expectConfigError(
        () => readPdfRuntimeConfig(env),
        ["INVOICE_PDFS_ENABLED"],
        typeof value === "string" && value.trim().length > 0 ? [value.trim()] : [],
      );
    }
  });

  it("A1.3 parses valid enabled configuration and preserves nonblank credentials un-trimmed", () => {
    const env = validPdfEnv({
      INVOICE_PDF_BLOB_S3_ACCESS_KEY: "  blob-key  ",
      INVOICE_PDF_BLOB_S3_SECRET_KEY: " blob-secret ",
      INVOICE_PDF_LOGO_S3_ACCESS_KEY: " logo-key",
      INVOICE_PDF_LOGO_S3_SECRET_KEY: "logo-secret ",
    });
    const config = readPdfRuntimeConfig(env);
    expect(config).not.toBeNull();
    expect(config?.rendererRevision).toBe("typst-v1");
    expect(config?.blobs).toEqual({
      endpoint: "https://blobs.s3.example.test",
      bucket: "eyadex-pdf-blobs",
      region: "me-central-1",
      accessKey: "  blob-key  ",
      secretKey: " blob-secret ",
    });
    expect(config?.logos).toEqual({
      endpoint: "https://logos.s3.example.test",
      bucket: "eyadex-pdf-logos",
      region: "me-central-1",
      accessKey: " logo-key",
      secretKey: "logo-secret ",
    });
    expect(config?.cipher.writeVersion).toBe(1);
  });

  it("A1.3 reports each missing required variable individually", () => {
    const required = [
      "INVOICE_PDF_RENDERER_REVISION",
      "INVOICE_PDF_BLOB_S3_ENDPOINT",
      "INVOICE_PDF_BLOB_S3_BUCKET",
      "INVOICE_PDF_BLOB_S3_REGION",
      "INVOICE_PDF_BLOB_S3_ACCESS_KEY",
      "INVOICE_PDF_BLOB_S3_SECRET_KEY",
      "INVOICE_PDF_LOGO_S3_ENDPOINT",
      "INVOICE_PDF_LOGO_S3_BUCKET",
      "INVOICE_PDF_LOGO_S3_REGION",
      "INVOICE_PDF_LOGO_S3_ACCESS_KEY",
      "INVOICE_PDF_LOGO_S3_SECRET_KEY",
    ] as const;
    for (const name of required) {
      const env = validPdfEnv();
      delete env[name];
      expectConfigError(() => readPdfRuntimeConfig(env), [name], []);
    }
  });

  it("A1.3 rejects invalid S3 endpoints (protocol, userinfo, path, query, fragment)", () => {
    const badEndpoints = [
      "ftp://s3.example.test",
      "https://user:pass@s3.example.test",
      "https://s3.example.test/prefix",
      "https://s3.example.test/?x=1",
      "https://s3.example.test/#frag",
      "not-a-url",
    ];
    for (const endpoint of badEndpoints) {
      expectConfigError(
        () => readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_BLOB_S3_ENDPOINT: endpoint })),
        ["INVOICE_PDF_BLOB_S3_ENDPOINT"],
        ["user:pass", "prefix", "x=1", "frag"],
      );
      expectConfigError(
        () => readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_LOGO_S3_ENDPOINT: endpoint })),
        ["INVOICE_PDF_LOGO_S3_ENDPOINT"],
        ["user:pass", "prefix", "x=1", "frag"],
      );
    }
  });

  it("A1.3 rejects invalid bucket names, invalid regions, and blank credentials", () => {
    for (const bucket of ["A", "UPPERCASE", "-bad", "bad-", "ab", "a".repeat(64)]) {
      expectConfigError(
        () => readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_BLOB_S3_BUCKET: bucket })),
        ["INVOICE_PDF_BLOB_S3_BUCKET"],
        [],
      );
    }
    for (const region of ["", "   ", "US_EAST_1", "me central"]) {
      expectConfigError(
        () => readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_LOGO_S3_REGION: region })),
        ["INVOICE_PDF_LOGO_S3_REGION"],
        [],
      );
    }
    for (const key of [
      "INVOICE_PDF_BLOB_S3_ACCESS_KEY",
      "INVOICE_PDF_BLOB_S3_SECRET_KEY",
      "INVOICE_PDF_LOGO_S3_ACCESS_KEY",
      "INVOICE_PDF_LOGO_S3_SECRET_KEY",
    ]) {
      expectConfigError(() => readPdfRuntimeConfig(validPdfEnv({ [key]: "   \t  " })), [key], []);
    }
  });

  it("A1.3 rejects shared access keys and identical canonical (origin, bucket) pairs", () => {
    expectConfigError(
      () =>
        readPdfRuntimeConfig(
          validPdfEnv({
            INVOICE_PDF_BLOB_S3_ACCESS_KEY: "same-key-synthetic",
            INVOICE_PDF_LOGO_S3_ACCESS_KEY: "same-key-synthetic",
          }),
        ),
      ["INVOICE_PDF_BLOB_S3_ACCESS_KEY", "INVOICE_PDF_LOGO_S3_ACCESS_KEY"],
      ["same-key-synthetic"],
    );
    expectConfigError(
      () =>
        readPdfRuntimeConfig(
          validPdfEnv({
            INVOICE_PDF_BLOB_S3_ENDPOINT: "http://s3.local:80/",
            INVOICE_PDF_LOGO_S3_ENDPOINT: "http://s3.local/",
            INVOICE_PDF_BLOB_S3_BUCKET: "shared-bucket",
            INVOICE_PDF_LOGO_S3_BUCKET: "shared-bucket",
          }),
        ),
      ["INVOICE_PDF_BLOB_S3_BUCKET", "INVOICE_PDF_LOGO_S3_BUCKET"],
      ["shared-bucket", "s3.local"],
    );
  });

  it("A1.3 validates rendererRevision length 250 boundary and forbids colons", () => {
    const rev250 = "a".repeat(250);
    expect(
      readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_RENDERER_REVISION: rev250 }))
        ?.rendererRevision,
    ).toBe(rev250);
    for (const bad of ["", "a".repeat(251), "typst:1", "typst v1"]) {
      expectConfigError(
        () => readPdfRuntimeConfig(validPdfEnv({ INVOICE_PDF_RENDERER_REVISION: bad })),
        ["INVOICE_PDF_RENDERER_REVISION"],
        bad.length > 0 && bad.length <= 20 ? [bad] : [],
      );
    }
  });

  it("A1.3 translates KeyConfigError variable without leaking secret or reason", () => {
    const badKey = "not-base64-secret-value";
    expectConfigError(
      () => readPdfRuntimeConfig(validPdfEnv({ MEDICAL_MASTER_KEY_V1: badKey })),
      ["MEDICAL_MASTER_KEY_V1"],
      [badKey, "must be 32 bytes"],
    );
    const envMissing = validPdfEnv();
    delete envMissing["MEDICAL_MASTER_KEY_V1"];
    expectConfigError(
      () => readPdfRuntimeConfig(envMissing),
      ["MEDICAL_MASTER_KEY_V1"],
      ["is missing"],
    );
    expectConfigError(
      () =>
        readPdfRuntimeConfig(
          validPdfEnv({ MEDICAL_KEY_VERSION: "0", MEDICAL_MASTER_KEY_V1: SYNTHETIC_KEY_V1 }),
        ),
      ["MEDICAL_KEY_VERSION"],
      ["positive integer"],
    );
    expectConfigError(
      () =>
        readPdfRuntimeConfig(
          validPdfEnv({ MEDICAL_KEY_VERSION: "1", MEDICAL_MASTER_KEY_V2: "not-base64" }),
        ),
      ["MEDICAL_MASTER_KEY_V2"],
      ["not-base64", "must be 32 bytes"],
    );
  });
});

describe("assertSamePdfDatabase", () => {
  it("accepts equivalent normalized postgres URLs", () => {
    expect(() =>
      assertSamePdfDatabase({
        app: "postgres://eyadex_app:synthetic-a@DB.LOCAL:5432/eyadex%5Fmain",
        platform: "postgresql://eyadex_platform:synthetic-b@db.local/eyadex_main",
        dispatcher: "postgres://eyadex_dispatcher:synthetic-c@db.local:5432/eyadex_main",
      }),
    ).not.toThrow();
    expect(() => assertSamePdfDatabase(validPdfDatabaseUrls())).not.toThrow();
  });

  it("rejects mismatched host, port, db, host query param, or invalid URLs without leakage", () => {
    const base = validPdfDatabaseUrls();
    const cases = [
      { ...base, platform: "postgres://eyadex_platform:secret-pw@other.local:5432/eyadex" },
      { ...base, dispatcher: "postgres://eyadex_dispatcher:secret-pw@127.0.0.1:5433/eyadex" },
      { ...base, app: "postgres://eyadex_app:secret-pw@127.0.0.1:5432/other_db" },
      { ...base, platform: "postgres://eyadex_platform:secret-pw@127.0.0.1:5432/eyadex?host=/s" },
      { ...base, app: "mysql://eyadex_app:secret-pw@127.0.0.1:5432/eyadex" },
      { ...base, app: "postgres://eyadex_app:secret-pw@127.0.0.1:5432/" },
      { ...base, app: "not-a-url-secret-pw" },
    ];
    for (const urls of cases) {
      expectConfigError(
        () => assertSamePdfDatabase(urls),
        ["DATABASE_URL", "PLATFORM_DATABASE_URL", "DISPATCHER_DATABASE_URL"],
        ["secret-pw", "other.local", "other_db", "5433", "/s"],
      );
    }
  });
});
