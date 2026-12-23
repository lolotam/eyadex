import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryPdfProcess } from "@eyadex/invoice-pdf/runtime";

import { S3PdfLogos } from "../shared/blob/s3-pdf-logos.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import { TypstPdfModelRenderer } from "./rendering/typst-pdf-model-renderer.ts";
import {
  createExecutionHarness,
  makeJob,
  makeSnapshot,
} from "./__tests__/execute-pdf-job-fakes.ts";

vi.mock("../../../../packages/invoice-pdf/src/runtime/pdf-dump-policy.ts", () => ({
  assertPdfDumpPolicy: () => undefined,
}));

const paths = {
  script: "/app/assets/invoice-pdf/render.mjs",
  typst: "/usr/local/bin/typst",
  qpdf: "/usr/local/bin/qpdf",
  fonts: "/app/assets/fonts",
  root: "/pdf-root",
};

let server: Server;
let logos: S3PdfLogos;
let releaseServer: (() => void) | undefined;
let resolveAborted: (() => void) | undefined;
let clientAborted = new Promise<void>((resolve) => {
  resolveAborted = resolve;
});

beforeAll(async () => {
  server = createServer((req, res) => {
    req.once("close", () => {
      if (!res.writableEnded) resolveAborted?.();
    });
    new Promise<void>((resolve) => {
      releaseServer = resolve;
      res.once("close", resolve);
    }).then(() => {
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  logos = new S3PdfLogos({
    endpoint: `http://127.0.0.1:${address.port}`,
    bucket: "logos-test",
    region: "us-east-1",
    accessKey: randomBytes(12).toString("hex"),
    secretKey: randomBytes(24).toString("hex"),
  });
});

afterAll(async () => {
  releaseServer?.();
  logos.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("createPdfJobExecution slow logo GET with real runtime (t)", () => {
  it("aborts a slow logo GET as store_unavailable without retiring the renderer or leaving temp files", async () => {
    clientAborted = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });
    const previousTmp = process.env["TMPDIR"];
    const isolatedTmp = await mkdtemp(join(tmpdir(), "eyadex-slow-logo-"));
    process.env["TMPDIR"] = isolatedTmp;
    const executeSpy = vi
      .spyOn(
        MemoryPdfProcess.prototype as unknown as { execute: () => Promise<Uint8Array> },
        "execute",
      )
      .mockResolvedValue(new Uint8Array(Buffer.from("%PDF-1.7")));
    const logoGetSpy = vi.spyOn(logos, "get");
    const renderer = new TypstPdfModelRenderer(paths, 30_000);
    const job = makeJob({ deadlineRemainingMs: 60_000 });
    const h = createExecutionHarness(job);
    h.setInputs({
      kind: "ready",
      snapshot: makeSnapshot(job, `clinic/${job.clinicId}/logo/${randomUUID()}`),
    });
    try {
      const result = await createPdfJobExecution({
        ...h.deps,
        logos,
        logoGetMaxMs: 300,
      })(job, renderer, new AbortController().signal);
      expect(logoGetSpy).toHaveBeenCalledOnce();
      expect(logoGetSpy.mock.calls[0]?.[3]).toBe(300);
      expect(result).toMatchObject({
        outcome: "failed",
        code: "store_unavailable",
        recorded: true,
      });
      expect(renderer.retired).toBe(false);
      expect(executeSpy).not.toHaveBeenCalled();
      await clientAborted;
      expect(await readdir(isolatedTmp)).toEqual([]);

      releaseServer?.();
      await new Promise((resolve) => setImmediate(resolve));
      expect(await readdir(isolatedTmp)).toEqual([]);
    } finally {
      releaseServer?.();
      logoGetSpy.mockRestore();
      executeSpy.mockRestore();
      if (previousTmp === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmp;
      await rm(isolatedTmp, { recursive: true, force: true });
    }
  });
});
