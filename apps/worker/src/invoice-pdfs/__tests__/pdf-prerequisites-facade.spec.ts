import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tx } from "@eyadex/db";

const verifyCatalogueMock = vi.fn<(tx: Tx) => Promise<void>>();

vi.mock("@eyadex/db/pdf-prerequisites-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@eyadex/db/pdf-prerequisites-catalog")>();
  return {
    ...actual,
    verifyPdfBaseline: (tx: Tx) => verifyCatalogueMock(tx),
  };
});

import { PdfBaselineError } from "@eyadex/db/pdf-prerequisites-catalog";
import { verifyPdfBaseline } from "../persistence/pg-pdf-prerequisites-catalog.ts";
import { PdfPrerequisiteError } from "../rendering/pdf-runtime-prerequisites.ts";

describe("worker pg-pdf-prerequisites-catalog facade", () => {
  beforeEach(() => {
    verifyCatalogueMock.mockReset();
  });

  it("resolves when the shared catalogue check succeeds", async () => {
    verifyCatalogueMock.mockResolvedValueOnce(undefined);
    await expect(verifyPdfBaseline({} as Tx)).resolves.toBeUndefined();
    expect(verifyCatalogueMock).toHaveBeenCalledTimes(1);
  });

  it("maps PdfBaselineError to PdfPrerequisiteError('database') without cause", async () => {
    verifyCatalogueMock.mockRejectedValueOnce(new PdfBaselineError());
    let caught: unknown;
    try {
      await verifyPdfBaseline({} as Tx);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PdfPrerequisiteError);
    const err = caught as PdfPrerequisiteError;
    expect(err.stage).toBe("database");
    expect(err.message).toBe("pdf_prerequisite_failed");
    expect(err.cause).toBeUndefined();
  });

  it("rethrows non-PdfBaselineError errors unchanged", async () => {
    const other = new Error("unexpected_non_catalogue_error");
    verifyCatalogueMock.mockRejectedValueOnce(other);
    await expect(verifyPdfBaseline({} as Tx)).rejects.toBe(other);
  });
});
