import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfigurationError } from "@eyadex/observability";

import { VALID_READ_ENV, envWith } from "../blob/__tests__/invoice-pdf-api-config-fixture.ts";
import { expectApiConfigVars, PDF_ENV_KEYS } from "./invoice-pdf-api-boot-fixtures.ts";

const ctorSpy = vi.hoisted(() => ({
  calls: [] as unknown[],
  throwWith: undefined as Error | undefined,
  instances: [] as Array<{ readonly options: unknown }>,
}));

vi.mock("../blob/s3-invoice-pdf-objects.ts", () => {
  class MockS3InvoicePdfObjects {
    readonly options: unknown;
    constructor(options: unknown) {
      ctorSpy.calls.push(options);
      if (ctorSpy.throwWith !== undefined) throw ctorSpy.throwWith;
      this.options = options;
      ctorSpy.instances.push(this);
    }
    async verifyBucket(): Promise<void> {
      return undefined;
    }
    async get(): Promise<never> {
      throw new Error("invoice_pdf_object_unavailable");
    }
    close(): void {
      return undefined;
    }
  }
  return { S3InvoicePdfObjects: MockS3InvoicePdfObjects };
});

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";

function throwingExtrasEnv(enabled: string | undefined): NodeJS.ProcessEnv {
  const env: Record<string, unknown> = {};
  if (enabled !== undefined) env["INVOICE_PDFS_ENABLED"] = enabled;
  for (const key of PDF_ENV_KEYS) {
    if (key === "INVOICE_PDFS_ENABLED") continue;
    Object.defineProperty(env, key, {
      enumerable: true,
      get() {
        throw new Error(`unexpected read of ${key}`);
      },
    });
  }
  return env as NodeJS.ProcessEnv;
}

beforeEach(() => {
  ctorSpy.calls.length = 0;
  ctorSpy.instances.length = 0;
  ctorSpy.throwWith = undefined;
});

afterEach(() => {
  ctorSpy.throwWith = undefined;
});

describe("composeInvoicePdfs — off (Group 1a)", () => {
  it.each([undefined, "", "false"])(
    "returns null for INVOICE_PDFS_ENABLED=%s without reading any other PDF key or constructing a client",
    (enabled) => {
      const result = composeInvoicePdfs(throwingExtrasEnv(enabled));
      expect(result).toBeNull();
      expect(ctorSpy.calls).toHaveLength(0);
    },
  );
});

describe("composeInvoicePdfs — invalid env (Group 1c)", () => {
  it("forwards the reader's ConfigurationError unchanged for a bad switch without constructing a client", () => {
    let caught: unknown;
    try {
      composeInvoicePdfs(envWith({ INVOICE_PDFS_ENABLED: "TRUE" }));
    } catch (error) {
      caught = error;
    }
    expectApiConfigVars(caught, ["INVOICE_PDFS_ENABLED"]);
    expect(ctorSpy.calls).toHaveLength(0);
  });

  it("forwards the reader's ConfigurationError unchanged for invalid reader fields and peer collisions", () => {
    let caughtInvalid: unknown;
    try {
      composeInvoicePdfs(
        envWith({
          INVOICE_PDF_READ_S3_ENDPOINT: "not-a-url",
          INVOICE_PDF_READ_S3_REGION: "",
        }),
      );
    } catch (error) {
      caughtInvalid = error;
    }
    expectApiConfigVars(caughtInvalid, [
      "INVOICE_PDF_READ_S3_ENDPOINT",
      "INVOICE_PDF_READ_S3_REGION",
    ]);
    expect(ctorSpy.calls).toHaveLength(0);

    let caughtCollision: unknown;
    try {
      composeInvoicePdfs(
        envWith({
          MEDICAL_BLOB_S3_ACCESS_KEY: VALID_READ_ENV["INVOICE_PDF_READ_S3_ACCESS_KEY"],
        }),
      );
    } catch (error) {
      caughtCollision = error;
    }
    expectApiConfigVars(caughtCollision, [
      "INVOICE_PDF_READ_S3_ACCESS_KEY",
      "MEDICAL_BLOB_S3_ACCESS_KEY",
    ]);
    expect(ctorSpy.calls).toHaveLength(0);
  });
});

describe("composeInvoicePdfs — on (Groups 2a, 2b)", () => {
  it("constructs exactly one S3InvoicePdfObjects with the reader's read object and projects the same revision to all three facets", () => {
    const boot = composeInvoicePdfs(envWith());
    expect(boot).not.toBeNull();
    expect(ctorSpy.calls).toHaveLength(1);
    expect(ctorSpy.calls[0]).toEqual({
      endpoint: VALID_READ_ENV["INVOICE_PDF_READ_S3_ENDPOINT"],
      bucket: VALID_READ_ENV["INVOICE_PDF_READ_S3_BUCKET"],
      region: VALID_READ_ENV["INVOICE_PDF_READ_S3_REGION"],
      accessKey: VALID_READ_ENV["INVOICE_PDF_READ_S3_ACCESS_KEY"],
      secretKey: VALID_READ_ENV["INVOICE_PDF_READ_S3_SECRET_KEY"],
    });
    const revision = boot!.facets.invoicePdfStatus.rendererRevision;
    expect(revision).toBe(VALID_READ_ENV["INVOICE_PDF_RENDERER_REVISION"]);
    expect(boot!.facets.invoicePdfRequest.rendererRevision).toBe(revision);
    expect(boot!.facets.invoicePdfDownload.rendererRevision).toBe(revision);
    expect(boot!.facets.invoicePdfDownload.objects).toBe(ctorSpy.instances[0]);
    expect(boot!.facets.invoicePdfDownload.clock).toBeUndefined();
    expect(boot!.facets.invoicePdfDownload.ids).toBeUndefined();
    expect("clock" in boot!.facets.invoicePdfDownload).toBe(false);
    expect("ids" in boot!.facets.invoicePdfDownload).toBe(false);
  });

  it("maps a throwing S3InvoicePdfObjects constructor to a sanitized ConfigurationError with no canary or cause", () => {
    const canary = "CANARY_SECRET_ENDPOINT_VALUE_7731";
    ctorSpy.throwWith = new Error(`invalid client config ${canary}`);
    let caught: unknown;
    try {
      composeInvoicePdfs(envWith());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    expectApiConfigVars(
      caught,
      ["INVOICE_PDF_READ_S3_ENDPOINT", "INVOICE_PDF_READ_S3_REGION"],
      [canary],
    );
  });
});
