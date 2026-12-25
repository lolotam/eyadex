import { access, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PdfCleanupError, PdfProcessError } from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PDF_LOGO_MAX_BYTES } from "../domain/pdf-logo.ts";
import { pdfLogoFile } from "./pdf-logo-file.ts";

const fsMock = vi.hoisted(() => ({ failWrite: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fsMock.failWrite) throw new Error("synthetic disk full");
      return actual.writeFile(...args);
    },
  };
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

async function withIsolatedTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const previous = process.env["TMPDIR"];
  const dir = await mkdtemp(join(tmpdir(), "eyadex-logo-test-"));
  process.env["TMPDIR"] = dir;
  try {
    return await fn(dir);
  } finally {
    if (previous === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("pdfLogoFile", () => {
  afterEach(() => {
    fsMock.failWrite = false;
  });

  it("writes a private 0700 directory and 0600 logo.png/logo.jpg and removes both on dispose", async () => {
    for (const [bytes, expectedName] of [
      [PNG, "logo.png"],
      [JPEG, "logo.jpg"],
    ] as const) {
      const logo = await pdfLogoFile(bytes);
      try {
        expect(logo.name).toBe(expectedName);
        const dirStat = await stat(logo.root);
        expect(dirStat.mode & 0o777).toBe(0o700);
        const filePath = join(logo.root, logo.name);
        const fileStat = await stat(filePath);
        expect(fileStat.mode & 0o777).toBe(0o600);
        expect(await readdir(logo.root)).toEqual([expectedName]);
      } finally {
        await logo.dispose();
      }
      await expect(access(logo.root)).rejects.toThrow();
    }
  });

  it("creates nothing on disk for invalid, empty or oversize bytes", async () => {
    await withIsolatedTmp(async (dir) => {
      const over = Buffer.alloc(PDF_LOGO_MAX_BYTES + 1, 0);
      PNG.copy(over);
      for (const invalid of [Buffer.alloc(0), Buffer.from("GIF89a"), over]) {
        const failure = await pdfLogoFile(invalid).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(PdfCauseError);
        expect((failure as PdfCauseError).pdfCause).toBe("pdf_invalid_model");
      }
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("cleans up the directory and throws PdfProcessError when writing fails", async () => {
    await withIsolatedTmp(async (dir) => {
      fsMock.failWrite = true;
      const failure = await pdfLogoFile(PNG).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PdfProcessError);
      expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("throws PdfProcessError when mkdtemp fails on an unusable TMPDIR", async () => {
    const previous = process.env["TMPDIR"];
    const base = await mkdtemp(join(tmpdir(), "eyadex-logo-missing-"));
    const missing = join(base, "does-not-exist");
    process.env["TMPDIR"] = missing;
    try {
      const failure = await pdfLogoFile(PNG).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PdfProcessError);
      expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      expect(await readdir(base)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previous;
      await rm(base, { recursive: true, force: true });
    }
  });

  it("throws PdfCleanupError when dispose cannot remove a non-empty logo directory", async () => {
    const logo = await pdfLogoFile(PNG);
    try {
      await writeFile(join(logo.root, "extra.tmp"), Buffer.from("x"));
      await expect(logo.dispose()).rejects.toBeInstanceOf(PdfCleanupError);
    } finally {
      await rm(logo.root, { recursive: true, force: true });
    }
  });
});
