import { BlobStoreAnswerError, type BlobStore, type BlobPutOptions } from "./blob-store.ts";

/**
 * The blob store the API tests bind instead of the S3 bucket: a map in memory, copies in and out so a
 * caller can never change what is stored. Never bound outside tests.
 */
export class MemoryBlobStore implements BlobStore {
  readonly #blobs = new Map<string, Buffer>();

  /** Every stored key and its bytes, for assertions on what left the API. */
  get stored(): ReadonlyMap<string, Buffer> {
    return this.#blobs;
  }

  // One synchronous step, the twin of the S3 store's single conditional request: no other put lands
  // between its check and its write, and a refused one leaves the stored bytes as they were.
  put(key: string, bytes: Buffer, options?: BlobPutOptions): Promise<void> {
    if (options?.onlyIfAbsent === true && this.#blobs.has(key)) {
      return Promise.reject(new BlobStoreAnswerError("upload", "status 412"));
    }
    this.#blobs.set(key, Buffer.from(bytes));
    return Promise.resolve();
  }

  get(key: string): Promise<Buffer> {
    const bytes = this.#blobs.get(key);
    if (bytes === undefined) return Promise.reject(new Error("blob not found"));
    return Promise.resolve(Buffer.from(bytes));
  }
}
