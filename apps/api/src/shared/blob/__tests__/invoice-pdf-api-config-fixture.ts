import { ConfigurationError } from "@eyadex/observability";
import { expect } from "vitest";

export const VALID_READ_ENV: Readonly<Record<string, string>> = {
  INVOICE_PDFS_ENABLED: "true",
  INVOICE_PDF_RENDERER_REVISION: "typst-v1",
  INVOICE_PDF_READ_S3_ENDPOINT: "https://pdf-read.example.test",
  INVOICE_PDF_READ_S3_BUCKET: "eyadex-invoice-pdfs",
  INVOICE_PDF_READ_S3_REGION: "me-central-1",
  INVOICE_PDF_READ_S3_ACCESS_KEY: "pdf-reader-synthetic",
  INVOICE_PDF_READ_S3_SECRET_KEY: "pdf-reader-secret-synthetic",
};

export const envWith = (overrides: Record<string, unknown> = {}): NodeJS.ProcessEnv =>
  ({ ...VALID_READ_ENV, ...overrides }) as NodeJS.ProcessEnv;

export function expectApiConfigError(
  run: () => unknown,
  expectedVariables: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
): ConfigurationError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigurationError);
  const err = caught as ConfigurationError;
  expect(err.name).toBe("ConfigurationError");
  expect(err.variables).toEqual(expectedVariables);
  expect(err.message).toBe(
    `Invalid API configuration: ${expectedVariables.join(", ")} — see .env.example`,
  );
  expect(err.cause).toBeUndefined();
  for (const forbidden of forbiddenSubstrings) {
    expect(err.message).not.toContain(forbidden);
  }
  return err;
}
