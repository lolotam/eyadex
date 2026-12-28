import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { BlobStoreAnswerError } from "../blob-store.ts";
import { MemoryBlobStore } from "../memory-blob-store.ts";

// Logo immutability (docs/specs/invoice-pdf-storage-and-activation.md §3.4 proof 7): the logo
// upload must be create-only, so the store's conditional put refuses an existing key with the
// S3 answer the adapter produces (412) and keeps the first bytes. A plain two-argument put
// stays an overwrite, because attachment uploads replace their content on purpose.

const key = (): string => `clinic/${randomUUID()}/logo/${randomUUID()}`;

const refused = async (put: Promise<void>): Promise<BlobStoreAnswerError> => {
  const caught = await put.then(
    () => new Error("expected a refused put"),
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(BlobStoreAnswerError);
  return caught as BlobStoreAnswerError;
};

describe("MemoryBlobStore conditional put", () => {
  it("refuses an existing key with the 412 answer and keeps the original bytes", async () => {
    const store = new MemoryBlobStore();
    const existing = key();
    const original = Buffer.from("first logo bytes");
    await store.put(existing, original);

    const error = await refused(
      store.put(existing, Buffer.from("second logo bytes"), { onlyIfAbsent: true }),
    );

    expect(error.operation).toBe("upload");
    expect(error.detail).toBe("status 412");
    expect(error.message).not.toContain(existing);
    expect((await store.get(existing)).equals(original)).toBe(true);
  });

  it("refuses an existing key even when the new bytes are identical", async () => {
    const store = new MemoryBlobStore();
    const existing = key();
    const bytes = Buffer.from("same bytes");
    await store.put(existing, bytes);

    await refused(store.put(existing, bytes, { onlyIfAbsent: true }));

    expect((await store.get(existing)).equals(bytes)).toBe(true);
  });

  it("stores a missing key like any first upload", async () => {
    const store = new MemoryBlobStore();
    const fresh = key();
    const bytes = Buffer.from("a new logo");

    await store.put(fresh, bytes, { onlyIfAbsent: true });

    expect((await store.get(fresh)).equals(bytes)).toBe(true);
  });

  it("keeps the plain two-argument put an overwrite", async () => {
    const store = new MemoryBlobStore();
    const existing = key();
    await store.put(existing, Buffer.from("first"));
    const second = Buffer.from("second");

    await store.put(existing, second);

    expect((await store.get(existing)).equals(second)).toBe(true);
  });
});
