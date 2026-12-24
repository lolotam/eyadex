import { describe, expect, it, vi } from "vitest";
import { ConfigurationError } from "@eyadex/observability";

import { openPdfRuntimeResources } from "../pdf-runtime-resources.ts";
import {
  PDF_RENDER_EXECUTION_MS,
  PdfPrerequisiteError,
  WORKER_PDF_PATHS,
} from "../rendering/pdf-runtime-prerequisites.ts";
import {
  fakeBlobs,
  fakeDatabase,
  fakeLogos,
  fakeOutbox,
  fakeRenderer,
  validPdfConfig,
  validPdfDatabaseUrls,
} from "./pdf-runtime-fixtures.ts";

function buildDeps() {
  const db = fakeDatabase();
  const platform = fakeDatabase();
  const outbox = fakeOutbox();
  const blobs = fakeBlobs();
  const logos = fakeLogos();
  const renderer = fakeRenderer();
  const ids = { newId: () => "00000000-0000-7000-8000-000000000001" };
  const deps = {
    config: validPdfConfig(),
    databaseUrls: validPdfDatabaseUrls(),
    platform,
    outbox,
    ids,
    monotonicNow: () => 0,
    createDatabase: vi.fn(() => db),
    verifyDatabase: vi.fn(async () => undefined),
    verifyDumpPolicy: vi.fn(() => undefined),
    verifyPaths: vi.fn(async () => undefined),
    probeTemporarySpace: vi.fn(async () => undefined),
    createRenderer: vi.fn(() => renderer),
    createBlobs: vi.fn(() => blobs),
    createLogos: vi.fn(() => logos),
  };
  return { deps, db, platform, outbox, blobs, logos, renderer };
}

describe("openPdfRuntimeResources", () => {
  it("A1.4 opens a dedicated pool with the exact 6 options and delegates ping() to db.ping()", async () => {
    const { deps, db, platform, outbox, blobs, logos, renderer } = buildDeps();
    const signal = new AbortController().signal;
    const resources = await openPdfRuntimeResources(deps, signal);

    expect(deps.createDatabase).toHaveBeenCalledTimes(1);
    expect(deps.createDatabase).toHaveBeenCalledWith({
      url: deps.databaseUrls.app,
      role: "eyadex_app",
      ids: deps.ids,
      maxConnections: 4,
      transactionTimeoutMs: 4_000,
      connectTimeoutSeconds: 2,
    });
    expect(deps.verifyPaths).toHaveBeenCalledWith(WORKER_PDF_PATHS);
    expect(deps.createRenderer).toHaveBeenCalledWith(WORKER_PDF_PATHS, PDF_RENDER_EXECUTION_MS);
    expect(blobs.verifyBucket).toHaveBeenCalledWith(signal);
    expect(blobs.put).not.toHaveBeenCalled();
    expect(logos.get).not.toHaveBeenCalled();

    expect(resources.db).toBe(db);
    expect(resources.renderer).toBe(renderer);
    expect(resources.blobs).toBe(blobs);
    expect(resources.logos).toBe(logos);
    expect(resources.finder).toBeDefined();
    expect(resources.store).toBeDefined();
    expect(resources.ledger).toBeDefined();
    expect(resources.eligibility).toBeDefined();
    expect(resources.inputs).toBeDefined();
    expect(resources.expiry).toBeDefined();
    expect(resources.cleanup).toBeDefined();
    expect(resources.scans).toBeDefined();
    expect(resources.probes).toBeDefined();
    expect(resources.execute).toBeTypeOf("function");
    expect(resources.sweep.sweep).toBeTypeOf("function");
    expect(resources.scan.scan).toBeTypeOf("function");

    await resources.ping();
    expect(db.ping).toHaveBeenCalledTimes(1);
    expect(platform.ping).not.toHaveBeenCalled();
    expect(outbox.ping).not.toHaveBeenCalled();

    await resources.close();
    await resources.close();
    expect(blobs.close).toHaveBeenCalledTimes(1);
    expect(logos.close).toHaveBeenCalledTimes(1);
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("A1.4 rejects mismatched database URLs before creating the dedicated pool", async () => {
    const { deps, platform, outbox } = buildDeps();
    deps.databaseUrls = {
      ...deps.databaseUrls,
      platform: "postgres://eyadex_platform:synthetic@other.local:5432/eyadex",
    };
    await expect(openPdfRuntimeResources(deps, new AbortController().signal)).rejects.toThrow(
      ConfigurationError,
    );
    expect(deps.createDatabase).not.toHaveBeenCalled();
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("A1.8 releases owned handles when verifyBucket rejects", async () => {
    const { deps, db, platform, outbox, blobs, logos } = buildDeps();
    const bucketErr = new ConfigurationError("worker", ["INVOICE_PDF_BLOB_S3_BUCKET"]);
    blobs.verifyBucket.mockRejectedValueOnce(bucketErr);

    await expect(openPdfRuntimeResources(deps, new AbortController().signal)).rejects.toBe(
      bucketErr,
    );
    expect(blobs.close).toHaveBeenCalledTimes(1);
    expect(logos.close).toHaveBeenCalledTimes(1);
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("A1.9 cleans up already-opened owned handles on failure at every stage without masking the primary error", async () => {
    const stages: readonly {
      readonly name: string;
      readonly breakIt: (d: ReturnType<typeof buildDeps>) => {
        readonly err: Error;
        readonly expectDb: number;
        readonly expectClients: number;
        readonly expectBlobOnly?: boolean;
      };
    }[] = [
      {
        name: "createDatabase",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new Error("pool-boom");
          d.deps.createDatabase.mockImplementationOnce(() => {
            throw err;
          });
          return { err, expectDb: 0, expectClients: 0 };
        },
      },
      {
        name: "verifyDatabase",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new PdfPrerequisiteError("database");
          d.deps.verifyDatabase.mockRejectedValueOnce(err);
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "verifyDumpPolicy",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new PdfPrerequisiteError("dump_policy");
          d.deps.verifyDumpPolicy.mockImplementationOnce(() => {
            throw err;
          });
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "verifyPaths",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new PdfPrerequisiteError("paths");
          d.deps.verifyPaths.mockRejectedValueOnce(err);
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "probeTemporarySpace",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new PdfPrerequisiteError("temporary_space");
          d.deps.probeTemporarySpace.mockRejectedValueOnce(err);
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "createRenderer",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new Error("renderer-boom");
          d.deps.createRenderer.mockImplementationOnce(() => {
            throw err;
          });
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "createBlobs",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new Error("blobs-boom");
          d.deps.createBlobs.mockImplementationOnce(() => {
            throw err;
          });
          return { err, expectDb: 1, expectClients: 0 };
        },
      },
      {
        name: "createLogos",
        breakIt: (d: ReturnType<typeof buildDeps>) => {
          const err = new Error("logos-boom");
          d.deps.createLogos.mockImplementationOnce(() => {
            throw err;
          });
          d.blobs.close.mockImplementationOnce(() => {
            throw new Error("cleanup-mask");
          });
          return { err, expectDb: 1, expectClients: 0, expectBlobOnly: true };
        },
      },
    ];

    for (const stage of stages) {
      const ctx = buildDeps();
      const { err, expectDb, expectClients, expectBlobOnly } = stage.breakIt(ctx);
      await expect(openPdfRuntimeResources(ctx.deps, new AbortController().signal)).rejects.toBe(
        err,
      );
      expect(ctx.db.close, stage.name).toHaveBeenCalledTimes(expectDb);
      if (expectBlobOnly) {
        expect(ctx.blobs.close, stage.name).toHaveBeenCalledTimes(1);
        expect(ctx.logos.close, stage.name).toHaveBeenCalledTimes(0);
      } else {
        expect(ctx.blobs.close, stage.name).toHaveBeenCalledTimes(expectClients);
        expect(ctx.logos.close, stage.name).toHaveBeenCalledTimes(expectClients);
      }
      expect(ctx.platform.close, stage.name).not.toHaveBeenCalled();
      expect(ctx.outbox.close, stage.name).not.toHaveBeenCalled();
    }
  });

  it("A1.9 respects pre-aborted and mid-startup aborted signals", async () => {
    const pre = buildDeps();
    const preController = new AbortController();
    preController.abort(new Error("already-stopped"));
    await expect(openPdfRuntimeResources(pre.deps, preController.signal)).rejects.toThrow(
      "already-stopped",
    );
    expect(pre.deps.createDatabase).not.toHaveBeenCalled();

    const mid = buildDeps();
    const midController = new AbortController();
    mid.deps.verifyDatabase.mockImplementationOnce(async () => {
      midController.abort(new Error("mid-stop"));
    });
    await expect(openPdfRuntimeResources(mid.deps, midController.signal)).rejects.toThrow(
      "mid-stop",
    );
    expect(mid.deps.verifyPaths).not.toHaveBeenCalled();
    expect(mid.db.close).toHaveBeenCalledTimes(1);
    expect(mid.platform.close).not.toHaveBeenCalled();
    expect(mid.outbox.close).not.toHaveBeenCalled();
  });

  it("propagates pdf_resource_release_failed on close() after settling sync and async failures and memoizes", async () => {
    const { deps, db, blobs, logos } = buildDeps();
    let resolveDb!: () => void;
    let dbSettled = false;
    blobs.close.mockImplementationOnce(() => {
      throw new Error("sync-blob-synthetic-secret");
    });
    logos.close.mockImplementationOnce(() => Promise.reject(new Error("async-logo-synthetic")));
    db.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDb = () => {
            dbSettled = true;
            resolve();
          };
        }),
    );

    const resources = await openPdfRuntimeResources(deps, new AbortController().signal);
    const first = resources.close();
    const second = resources.close();
    expect(second).toBe(first);
    await Promise.resolve();
    expect(dbSettled).toBe(false);
    expect([blobs.close, logos.close, db.close].map((fn) => fn.mock.calls.length)).toEqual([
      1, 1, 1,
    ]);
    resolveDb();
    let caught: unknown;
    try {
      await first;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("pdf_resource_release_failed");
    expect((caught as { cause?: unknown }).cause).toBeUndefined();
    expect((caught as { errors?: unknown }).errors).toBeUndefined();
    expect(dbSettled).toBe(true);
    await expect(second).rejects.toBe(caught);
  });
});
