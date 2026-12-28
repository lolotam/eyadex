import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FieldCipher } from "./field-cipher.ts";
import { SealedFile } from "./sealed-file.ts";

const fsControl = vi.hoisted(() => ({
  rmError: undefined as Error | undefined,
  rmCalls: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: (prefix: string) =>
      actual.mkdtemp(prefix.replace("eyadex-sealed-", "eyadex-cleanup-spec-")),
    rm: async (...args: Parameters<typeof actual.rm>) => {
      fsControl.rmCalls += 1;
      if (fsControl.rmError !== undefined) throw fsControl.rmError;
      return actual.rm(...args);
    },
  };
});

afterEach(() => {
  fsControl.rmError = undefined;
  fsControl.rmCalls = 0;
});

function createCipher(): FieldCipher {
  return new FieldCipher(new Map([[1, randomBytes(32)]]), 1);
}

function createRef() {
  return {
    table: "invoice_pdf_upload_attempts",
    column: "content",
    rowId: `${randomUUID()}/${randomUUID()}`,
  };
}

async function sealSample(
  cipher: FieldCipher,
  clinicId: string,
  ref: ReturnType<typeof createRef>,
) {
  const signal = new AbortController().signal;
  const file = await SealedFile.create(cipher, clinicId, ref);
  try {
    await file.append(Buffer.from("%PDF-1.7 cleanup spec payload"), signal);
    await file.finish();
    const chunks: Buffer[] = [];
    for await (const chunk of file.ciphertext()) {
      chunks.push(Buffer.from(chunk));
    }
    return { ciphertext: Buffer.concat(chunks), storedLength: file.storedLength };
  } finally {
    await file.dispose();
  }
}

describe("SealedFile.receive cleanup failure hook (contract §6.1)", () => {
  it("calls onCleanupFailure once and rethrows the original error when dispose fails after receive error", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const originalError = new Error("source_stream_boom");
    const source = new Readable({
      read() {
        this.destroy(originalError);
      },
    });
    fsControl.rmError = new Error("simulated_rm_eperm");
    const onCleanupFailure = vi.fn();

    await expect(
      SealedFile.receive(
        source,
        cipher,
        clinicId,
        ref,
        new AbortController().signal,
        undefined,
        onCleanupFailure,
      ),
    ).rejects.toBe(originalError);

    expect(onCleanupFailure).toHaveBeenCalledTimes(1);
    expect(fsControl.rmCalls).toBe(1);
  });

  it("rethrows the original error without a hook when dispose fails after receive error", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const originalError = new Error("source_size_boom");
    const source = new Readable({
      read() {
        this.destroy(originalError);
      },
    });
    fsControl.rmError = new Error("simulated_rm_ebusy");

    await expect(
      SealedFile.receive(source, cipher, clinicId, ref, new AbortController().signal),
    ).rejects.toBe(originalError);
    expect(fsControl.rmCalls).toBe(1);
  });

  it("does not call onCleanupFailure when receive fails and dispose succeeds", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const source = Readable.from([Buffer.from("short")]);
    const onCleanupFailure = vi.fn();

    await expect(
      SealedFile.receive(
        source,
        cipher,
        clinicId,
        ref,
        new AbortController().signal,
        99,
        onCleanupFailure,
      ),
    ).rejects.toThrow("sealed_file_size_mismatch");

    expect(onCleanupFailure).not.toHaveBeenCalled();
    expect(fsControl.rmCalls).toBe(1);
  });

  it("does not call onCleanupFailure on a successful receive and resolves on second dispose", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const { ciphertext, storedLength } = await sealSample(cipher, clinicId, ref);
    fsControl.rmCalls = 0;
    const onCleanupFailure = vi.fn();

    const received = await SealedFile.receive(
      Readable.from([ciphertext]),
      cipher,
      clinicId,
      ref,
      new AbortController().signal,
      storedLength,
      onCleanupFailure,
    );
    expect(onCleanupFailure).not.toHaveBeenCalled();

    await received.dispose();
    const rmCallsAfterFirst = fsControl.rmCalls;
    expect(rmCallsAfterFirst).toBe(1);

    await expect(received.dispose()).resolves.toBeUndefined();
    expect(fsControl.rmCalls).toBe(rmCallsAfterFirst);
  });

  it("keeps dispose rejecting with its own error when rm fails directly", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const file = await SealedFile.create(cipher, clinicId, ref);
    const rmError = new Error("direct_dispose_rm_failure");
    fsControl.rmError = rmError;

    await expect(file.dispose()).rejects.toBe(rmError);
    expect(fsControl.rmCalls).toBe(1);
  });

  it("ignores a throwing onCleanupFailure hook and still rethrows the original receive error", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const originalError = new Error("source_error_before_throwing_hook");
    const source = new Readable({
      read() {
        this.destroy(originalError);
      },
    });
    fsControl.rmError = new Error("simulated_rm_with_throwing_hook");
    const onCleanupFailure = vi.fn(() => {
      throw new Error("caller_hook_boom");
    });

    await expect(
      SealedFile.receive(
        source,
        cipher,
        clinicId,
        ref,
        new AbortController().signal,
        undefined,
        onCleanupFailure,
      ),
    ).rejects.toBe(originalError);
    expect(onCleanupFailure).toHaveBeenCalledTimes(1);
  });
});
