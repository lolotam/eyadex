import { S3Client } from "@aws-sdk/client-s3";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { LoopbackS3Store, createGate } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import { DATABASE } from "../database.provider.ts";
import { expectBootStopped, loopbackPdfEnv } from "./invoice-pdf-api-boot-fixtures.ts";

vi.mock("../invoice-pdf-prerequisites.ts", () => ({
  verifyInvoicePdfApiDatabase: async () => undefined,
}));

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";

const fakeApp = {
  get: (token: unknown) => {
    if (token === DATABASE) return { withNoTenant: vi.fn() };
    throw new Error(`unexpected token ${String(token)}`);
  },
} as unknown as NestFastifyApplication;

const store = new LoopbackS3Store();
let destroySpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => store.start());
afterAll(() => store.stop());

beforeEach(() => {
  store.reset();
  destroySpy = vi.spyOn(S3Client.prototype, "destroy");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("InvoicePdfBoot probe abort against real loopback store (3g, 3h, 3i)", () => {
  it("cuts an in-flight GetBucketVersioning request on release(), rejects prove as stopped, ignores late valid response, and destroys once", async () => {
    const gate = createGate();
    const requestClosed = createGate();
    let lateAnswer: (() => void) | undefined;
    store.override = (req, res, recorded) => {
      if (recorded.operation !== "GetBucketVersioning") return false;
      req.once("close", () => requestClosed.arrive());
      gate.arrive();
      lateAnswer = () => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(
            '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></VersioningConfiguration>',
          );
        }
      };
      void gate.held.then(() => lateAnswer?.());
      return true;
    };

    const boot = composeInvoicePdfs(loopbackPdfEnv(store));
    expect(boot).not.toBeNull();
    let arrived = false;
    const provePromise = boot!.prove(fakeApp);
    const proveCheck = expectBootStopped(provePromise);
    proveCheck.catch(() => undefined);
    await Promise.race([
      gate.arrived.then(() => {
        arrived = true;
      }),
      provePromise.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    if (!arrived) {
      await proveCheck;
      expect(arrived).toBe(true);
    }

    const releasing = boot!.release();
    await requestClosed.arrived;
    gate.release();
    await releasing;
    await proveCheck;

    await boot!.release();
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]?.operation).toBe("GetBucketVersioning");
    expect(store.requests[0]?.principal).toBe("reader");
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });
});
