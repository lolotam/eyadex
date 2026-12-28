import { constants as fsConstants } from "node:fs";
import { describe, expect, it, vi, type Mock } from "vitest";

import {
  PDF_RENDER_EXECUTION_MS,
  PdfPrerequisiteError,
  WORKER_PDF_PATHS,
  probePdfTemporarySpace,
  verifyPdfDumpPolicy,
  verifyPdfRuntimePaths,
  type PdfPrerequisiteStage,
  type PdfTempSpaceOps,
} from "../rendering/pdf-runtime-prerequisites.ts";
import { fakePathOps, fakeTempSpaceOps } from "./pdf-runtime-fixtures.ts";

async function expectPrerequisiteError(
  fn: () => unknown | Promise<unknown>,
  stage: PdfPrerequisiteStage,
  forbidden: string[] = [],
) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PdfPrerequisiteError);
  const err = caught as PdfPrerequisiteError;
  expect(err.name).toBe("PdfPrerequisiteError");
  expect(err.stage).toBe(stage);
  expect(err.message).toBe("pdf_prerequisite_failed");
  for (const text of forbidden) {
    expect(err.message).not.toContain(text);
  }
}

describe("PDF runtime prerequisite constants and error shape", () => {
  it("A1.7 exposes exact WORKER_PDF_PATHS, render execution limit, and sanitized error", () => {
    expect(WORKER_PDF_PATHS).toEqual({
      script: "/app/assets/invoice-pdf/render.mjs",
      fonts: "/app/assets/fonts",
      typst: "/usr/local/bin/typst",
      qpdf: "/usr/local/bin/qpdf-memory",
      root: "/pdf-root",
    });
    expect(PDF_RENDER_EXECUTION_MS).toBe(30_000);
    const err = new PdfPrerequisiteError("paths");
    expect(err.name).toBe("PdfPrerequisiteError");
    expect(err.stage).toBe("paths");
    expect(err.message).toBe("pdf_prerequisite_failed");
  });
});

describe("verifyPdfDumpPolicy", () => {
  it("A1.7 passes when the check succeeds and wraps any thrown error", async () => {
    expect(() => verifyPdfDumpPolicy(() => undefined)).not.toThrow();
    await expectPrerequisiteError(
      () =>
        verifyPdfDumpPolicy(() => {
          throw new Error("core dump enabled at /proc/sys/kernel");
        }),
      "dump_policy",
      ["core dump", "/proc"],
    );
  });
});

describe("verifyPdfRuntimePaths", () => {
  it("A1.7 passes for canonical absolute NUL-free paths with required siblings, fonts, binaries, and non-writable root", async () => {
    await expect(verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps())).resolves.toBeUndefined();
  });

  it("A1.7 rejects relative paths, NUL bytes, and realpath/symlink mismatches", async () => {
    const relativeOps = fakePathOps();
    await expectPrerequisiteError(
      () => verifyPdfRuntimePaths({ ...WORKER_PDF_PATHS, script: "render.mjs" }, relativeOps),
      "paths",
      ["render.mjs"],
    );
    expect(relativeOps.realpath).not.toHaveBeenCalled();
    expect(relativeOps.lstat).not.toHaveBeenCalled();
    const nulOps = fakePathOps();
    await expectPrerequisiteError(
      () => verifyPdfRuntimePaths({ ...WORKER_PDF_PATHS, typst: "/usr/local/bin/typst\0" }, nulOps),
      "paths",
      ["typst"],
    );
    expect(nulOps.realpath).not.toHaveBeenCalled();
    expect(nulOps.lstat).not.toHaveBeenCalled();
    await expectPrerequisiteError(
      () =>
        verifyPdfRuntimePaths(
          WORKER_PDF_PATHS,
          fakePathOps({
            realpath: vi.fn(async (target: string) =>
              target === WORKER_PDF_PATHS.script ? "/elsewhere/render.mjs" : target,
            ),
          }),
        ),
      "paths",
      ["elsewhere"],
    );
    for (const mismatched of [
      "/app/assets/invoice-pdf/template.mjs",
      "/app/assets/fonts/Amiri-Regular.ttf",
    ]) {
      const realpath = vi.fn(async (target: string) =>
        target === mismatched ? "/elsewhere/symlink-target" : target,
      );
      await expectPrerequisiteError(
        () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ realpath })),
        "paths",
        ["symlink-target"],
      );
    }
  });

  it("A1.7 rejects non-file script, non-directory fonts or root, missing siblings/fonts, non-executable binaries, and writable/non-searchable root", async () => {
    const nonFile = vi.fn(async (target: string) => ({
      isFile: () => target !== WORKER_PDF_PATHS.script,
      isDirectory: () => target === WORKER_PDF_PATHS.fonts || target === WORKER_PDF_PATHS.root,
      isSymbolicLink: () => false,
    }));
    await expectPrerequisiteError(
      () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ lstat: nonFile })),
      "paths",
    );
    for (const nonDirTarget of [WORKER_PDF_PATHS.fonts, WORKER_PDF_PATHS.root]) {
      const lstat = vi.fn(async (target: string) => ({
        isFile: () => target !== WORKER_PDF_PATHS.fonts && target !== WORKER_PDF_PATHS.root,
        isDirectory: () =>
          target !== nonDirTarget &&
          (target === WORKER_PDF_PATHS.fonts || target === WORKER_PDF_PATHS.root),
        isSymbolicLink: () => false,
      }));
      await expectPrerequisiteError(
        () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ lstat })),
        "paths",
      );
    }
    const missingTargets = [
      "/app/assets/invoice-pdf/template.mjs",
      "/app/assets/invoice-pdf/bind.mjs",
      "/app/assets/invoice-pdf/page-order.mjs",
      "/app/assets/fonts/Amiri-Regular.ttf",
      "/app/assets/fonts/Amiri-Bold.ttf",
    ];
    for (const missing of missingTargets) {
      const access = vi.fn(async (target: string, mode?: number) => {
        if (target === missing) throw new Error("ENOENT");
        if (target === "/pdf-root" && mode === fsConstants.W_OK) throw new Error("EACCES");
      });
      await expectPrerequisiteError(
        () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ access })),
        "paths",
        [missing],
      );
    }
    for (const bin of [WORKER_PDF_PATHS.typst, WORKER_PDF_PATHS.qpdf]) {
      const access = vi.fn(async (target: string, mode?: number) => {
        if (target === bin && mode === fsConstants.X_OK) throw new Error("EACCES");
        if (target === "/pdf-root" && mode === fsConstants.W_OK) throw new Error("EACCES");
      });
      await expectPrerequisiteError(
        () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ access })),
        "paths",
      );
    }
    await expectPrerequisiteError(
      () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ access: vi.fn(async () => {}) })),
      "paths",
    );
    const nonSearchableRoot = vi.fn(async (target: string, mode?: number) => {
      if (target === "/pdf-root" && (mode === fsConstants.X_OK || mode === fsConstants.W_OK)) {
        throw new Error("EACCES");
      }
    });
    await expectPrerequisiteError(
      () => verifyPdfRuntimePaths(WORKER_PDF_PATHS, fakePathOps({ access: nonSearchableRoot })),
      "paths",
    );
  });
});

describe("probePdfTemporarySpace", () => {
  type ProbeHandle = Awaited<ReturnType<NonNullable<PdfTempSpaceOps["open"]>>>;
  const makeHandle = (overrides: { [K in keyof ProbeHandle]?: Mock<ProbeHandle[K]> } = {}) => ({
    write: vi.fn(async () => ({ bytesWritten: 1, buffer: Buffer.from([0]) })),
    stat: vi.fn(async () => ({ mode: 0o100600, isFile: () => true })),
    close: vi.fn(async () => undefined),
    ...overrides,
  });

  const probe = (
    overrides: Parameters<typeof fakeTempSpaceOps>[0] = {},
    forbidden: string[] = [],
  ) =>
    expectPrerequisiteError(
      () => probePdfTemporarySpace(fakeTempSpaceOps(overrides)),
      "temporary_space",
      forbidden,
    );

  it("A1.7 creates a 0700 dir, writes 1 byte to a 0600 wx file, closes, unlinks, and removes the dir", async () => {
    const ops = fakeTempSpaceOps();
    await expect(probePdfTemporarySpace(ops)).resolves.toBeUndefined();
    expect(ops.mkdtemp).toHaveBeenCalledWith(expect.stringContaining("/tmp/eyadex-pdf-probe-"));
    expect(ops.open).toHaveBeenCalledWith(expect.stringContaining("/probe"), "wx", 0o600);
    expect(ops.unlink).toHaveBeenCalledTimes(1);
    expect(ops.rmdir).toHaveBeenCalledTimes(1);
  });

  it("A1.7 rejects relative, NUL, symlink, or /pdf-root tmpdir and wrong permissions on Linux", async () => {
    const badTmpdirs: [Parameters<typeof fakeTempSpaceOps>[0], string[]][] = [
      [{ tmpdir: () => "relative/tmp" }, ["relative/tmp"]],
      [{ tmpdir: () => "/tmp\0bad" }, []],
      [{ realpath: vi.fn(async (t: string) => (t === "/tmp" ? "/var/tmp" : t)) }, []],
      [{ tmpdir: () => "/pdf-root" }, []],
      [{ stat: vi.fn(async () => ({ mode: 0o040755, isDirectory: () => true })) }, []],
    ];
    for (const [override, forbidden] of badTmpdirs) await probe(override, forbidden);
    const badFile = makeHandle({
      stat: vi.fn(async () => ({ mode: 0o100644, isFile: () => true })),
    });
    await probe({ open: vi.fn(async () => badFile) });
    expect(badFile.close).toHaveBeenCalledTimes(1);
  });

  it("A1.7 fails on each step and still cleans up created resources without masking the primary error", async () => {
    await probe(
      {
        mkdtemp: vi.fn(async () => {
          throw new Error("ENOSPC");
        }),
      },
      ["ENOSPC"],
    );

    const openUnlink = vi.fn(async () => undefined);
    const openRmdir = vi.fn(async () => undefined);
    await probe({
      open: vi.fn(async () => {
        throw new Error("EACCES");
      }),
      unlink: openUnlink,
      rmdir: openRmdir,
    });
    expect(openRmdir).toHaveBeenCalledTimes(1);
    expect(openUnlink).not.toHaveBeenCalled();

    const writeHandle = makeHandle({
      write: vi.fn(async () => {
        throw new Error("ENOSPC");
      }),
    });
    const writeUnlink = vi.fn(async () => undefined);
    const writeRmdir = vi.fn(async () => undefined);
    await probe({ open: vi.fn(async () => writeHandle), unlink: writeUnlink, rmdir: writeRmdir });
    expect(writeHandle.close).toHaveBeenCalledTimes(1);
    expect(writeUnlink).toHaveBeenCalledTimes(1);
    expect(writeRmdir).toHaveBeenCalledTimes(1);

    const closeHandle = makeHandle({
      close: vi.fn(async () => {
        throw new Error("close-boom");
      }),
    });
    const closeUnlink = vi.fn(async () => undefined);
    const closeRmdir = vi.fn(async () => undefined);
    await probe({ open: vi.fn(async () => closeHandle), unlink: closeUnlink, rmdir: closeRmdir }, [
      "close-boom",
    ]);
    expect(closeUnlink).toHaveBeenCalledTimes(1);
    expect(closeRmdir).toHaveBeenCalledTimes(1);

    for (const step of ["unlink", "rmdir"] as const) {
      await probe(
        {
          [step]: vi.fn(async () => {
            throw new Error(`failed-${step}`);
          }),
        },
        [step],
      );
    }
  });
});
