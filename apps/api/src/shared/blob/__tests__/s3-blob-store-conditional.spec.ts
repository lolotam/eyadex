import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BlobStoreAnswerError, S3BlobStore } from "../s3-blob-store.ts";

// The adapter side of logo immutability (docs/specs/invoice-pdf-storage-and-activation.md §3.4
// proof 7): the conditional put must reach the store as `If-None-Match: *`, so the store itself
// refuses a second upload with 412, and that answer maps to the same BlobStoreAnswerError shape
// as any other refused upload. A plain two-argument put sends no conditional header, so the
// attachment uploads keep replacing their content. A real MinIO round trip runs in
// s3-blob-store.db.spec.ts (run by the coordinator).

const KEY = `clinic/${randomUUID()}/logo/${randomUUID()}`;
let status = 200;
let seen: IncomingMessage | undefined;
let server: Server;

// The assignment happens inside the server callback, so the header is read through a function
// instead of the narrowed `seen` variable.
const seenHeader = (name: string): string | string[] | undefined => seen?.headers[name];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen = req;
    req.resume();
    req.on("end", () => {
      // A body with an `<Error>` document is an embedded error to the SDK even on a 200, so a
      // stored upload answers empty and only a refusal carries the S3 error body.
      if (status >= 200 && status < 300) {
        res.writeHead(status);
        res.end();
        return;
      }
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>Status${status}</Code></Error>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const store = (): S3BlobStore =>
  new S3BlobStore({
    endpoint: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    bucket: "eyadex-medical-test",
    region: "us-east-1",
    accessKey: randomBytes(8).toString("hex"),
    secretKey: randomBytes(16).toString("hex"),
    timeoutMs: 5_000,
  });

describe("S3BlobStore conditional put", () => {
  it("sends If-None-Match: * on a conditional put and stores on success", async () => {
    status = 200;
    seen = undefined;

    await store().put(KEY, randomBytes(16), { onlyIfAbsent: true });

    expect(seenHeader("if-none-match")).toBe("*");
  });

  it("sends no conditional header on the plain two-argument put", async () => {
    status = 200;
    seen = undefined;

    await store().put(KEY, randomBytes(16));

    expect(seenHeader("if-none-match")).toBeUndefined();
  });

  it("maps a 412 on a conditional put to an upload answer error carrying the status only", async () => {
    status = 412;
    seen = undefined;

    const caught = await store()
      .put(KEY, randomBytes(16), { onlyIfAbsent: true })
      .then(
        () => new Error("expected a refused put"),
        (error: unknown) => error,
      );

    expect(caught).toBeInstanceOf(BlobStoreAnswerError);
    const error = caught as BlobStoreAnswerError;
    expect(error.operation).toBe("upload");
    expect(error.detail).toBe("status 412");
    expect(error.message).not.toContain(KEY);
    expect(error.cause).toBeUndefined();
  });
});
