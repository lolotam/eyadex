import { access, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOGO_MAX_BYTES } from "../domain/logo.ts";
import { pdfLogoFile } from "../rendering/pdf-logo-file.ts";
import { PdfCleanupError, PdfProcessError } from "../rendering/pdf-process.ts";

const fsMock = vi.hoisted(() => ({
  failWrite: false,
  writeCalls: 0,
  parentExistedOnWrite: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      // Only force writeFile failure when explicitly toggled; all other fs calls stay real.
      if (fsMock.failWrite) {
        fsMock.writeCalls += 1;
        const target = typeof args[0] === "string" ? args[0] : undefined;
        if (target) {
          await actual.stat(dirname(target)).then(
            (info) => {
              fsMock.parentExistedOnWrite = info.isDirectory();
            },
            () => {
              fsMock.parentExistedOnWrite = false;
            },
          );
        }
        throw new Error("synthetic disk full");
      }
      return actual.writeFile(...args);
    },
  };
});

// Smallest synthetic headers accepted by logoType().
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

async function withIsolatedTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const previous = process.env["TMPDIR"];
  const dir = await mkdtemp(join(tmpdir(), "eyadex-api-logo-test-"));
  process.env["TMPDIR"] = dir;
  try {
    return await fn(dir);
  } finally {
    if (previous === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("pdfLogoFile temp directory behavior", () => {
  afterEach(() => {
    fsMock.failWrite = false;
    fsMock.writeCalls = 0;
    fsMock.parentExistedOnWrite = false;
  });

  it("writes distinct 0700 directories with 0600 logo.png and logo.jpg and removes both on dispose", async () => {
    await withIsolatedTmp(async (dir) => {
      const roots = new Set<string>();
      for (const [bytes, expectedName] of [
        [PNG, "logo.png"],
        [JPEG, "logo.jpg"],
      ] as const) {
        const logo = await pdfLogoFile(bytes);
        try {
          roots.add(logo.root);
          expect(logo.name).toBe(expectedName);
          const dirStat = await stat(logo.root);
          expect(dirStat.mode & 0o777).toBe(0o700);
          const fileStat = await stat(join(logo.root, logo.name));
          expect(fileStat.mode & 0o777).toBe(0o600);
          expect(await readdir(logo.root)).toEqual([expectedName]);
        } finally {
          await logo.dispose();
        }
        await expect(access(logo.root)).rejects.toThrow();
      }
      expect(roots.size).toBe(2);
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("refuses invalid, empty, and oversize bytes with plain PdfProcessError before creating a directory", async () => {
    await withIsolatedTmp(async (dir) => {
      const over = Buffer.alloc(LOGO_MAX_BYTES + 1, 0);
      PNG.copy(over);
      for (const invalid of [Buffer.alloc(0), Buffer.from("GIF89a"), over]) {
        const failure = await pdfLogoFile(invalid).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(PdfProcessError);
        expect(failure).not.toBeInstanceOf(PdfCleanupError);
        expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      }
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("cleans up the directory and throws plain PdfProcessError when writing fails", async () => {
    await withIsolatedTmp(async (dir) => {
      fsMock.failWrite = true;
      const failure = await pdfLogoFile(PNG).catch((error: unknown) => error);
      expect(fsMock.writeCalls).toBe(1);
      expect(fsMock.parentExistedOnWrite).toBe(true);
      expect(failure).toBeInstanceOf(PdfProcessError);
      expect(failure).not.toBeInstanceOf(PdfCleanupError);
      expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("throws plain PdfProcessError when mkdtemp fails on an unusable TMPDIR", async () => {
    const previous = process.env["TMPDIR"];
    const base = await mkdtemp(join(tmpdir(), "eyadex-api-logo-missing-"));
    process.env["TMPDIR"] = join(base, "does-not-exist");
    try {
      const failure = await pdfLogoFile(PNG).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PdfProcessError);
      expect(failure).not.toBeInstanceOf(PdfCleanupError);
      expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      expect(await readdir(base)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previous;
      await rm(base, { recursive: true, force: true });
    }
  });

  it("throws PdfCleanupError when dispose cannot remove a non-empty logo directory", async () => {
    await withIsolatedTmp(async () => {
      const logo = await pdfLogoFile(PNG);
      try {
        await writeFile(join(logo.root, "extra.tmp"), Buffer.from("x"));
        await expect(logo.dispose()).rejects.toBeInstanceOf(PdfCleanupError);
      } finally {
        await rm(logo.root, { recursive: true, force: true });
      }
    });
  });
});
