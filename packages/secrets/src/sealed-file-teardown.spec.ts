import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { FieldCipher } from "./field-cipher.ts";
import { SealedFile } from "./sealed-file.ts";

// A spool prefix of its own: the base spec counts every `eyadex-sealed-*` directory of the shared
// temporary folder, so a spool made here while it runs would fail its equality.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: (prefix: string) =>
      actual.mkdtemp(prefix.replace("eyadex-sealed-", "eyadex-teardown-spec-")),
  };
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

function makeTeardownErrorSource(
  data: Buffer,
  options: { autoDestroy?: boolean; midError?: Error; stall?: Promise<void> } = {},
): Readable {
  let pushed = false;
  return new Readable({
    ...(options.autoDestroy === undefined ? {} : { autoDestroy: options.autoDestroy }),
    read() {
      if (pushed) return;
      pushed = true;
      if (options.midError !== undefined) {
        this.push(data.subarray(0, Math.max(1, Math.floor(data.length / 2))));
        setImmediate(() => this.destroy(options.midError));
        return;
      }
      if (options.stall !== undefined) {
        this.push(data.subarray(0, Math.max(1, Math.floor(data.length / 2))));
        void options.stall.then(() => {
          this.push(data.subarray(Math.max(1, Math.floor(data.length / 2))));
          this.push(null);
        });
        return;
      }
      this.push(data);
      this.push(null);
    },
    destroy(err, callback) {
      callback(err ?? new Error("teardown_boom"));
    },
  });
}

async function flushTicks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function captureUncaught(run: () => Promise<void>): Promise<unknown[]> {
  const caught: unknown[] = [];
  const handler = (error: unknown) => {
    caught.push(error);
  };
  process.on("uncaughtException", handler);
  try {
    await run();
    await flushTicks();
  } finally {
    process.off("uncaughtException", handler);
  }
  return caught;
}

describe("SealedFile.receive error-listener bookkeeping on teardown", () => {
  it("early refusal on invalid expectedStoredLength leaves no uncaught error and zero error listeners", async () => {
    const cipher = createCipher();
    const source = makeTeardownErrorSource(Buffer.from("sample"));
    const uncaught = await captureUncaught(async () => {
      await expect(
        SealedFile.receive(
          source,
          cipher,
          randomUUID(),
          createRef(),
          new AbortController().signal,
          -1,
        ),
      ).rejects.toThrow("sealed_file_size_invalid");
    });
    expect(uncaught).toEqual([]);
    expect(source.listenerCount("error")).toBe(0);
  });

  it("early refusal on pre-aborted signal leaves no uncaught error and zero error listeners", async () => {
    const cipher = createCipher();
    const source = makeTeardownErrorSource(Buffer.from("sample"));
    const stop = new AbortController();
    const abortError = new Error("pre_aborted");
    stop.abort(abortError);
    const uncaught = await captureUncaught(async () => {
      await expect(
        SealedFile.receive(source, cipher, randomUUID(), createRef(), stop.signal),
      ).rejects.toBe(abortError);
    });
    expect(uncaught).toEqual([]);
    expect(source.listenerCount("error")).toBe(0);
  });

  it("autoDestroy: false source read to end resolves with no uncaught error and zero error listeners", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const data = Buffer.from("normal-end-payload");
    const source = makeTeardownErrorSource(data, { autoDestroy: false });
    const uncaught = await captureUncaught(async () => {
      const received = await SealedFile.receive(
        source,
        cipher,
        clinicId,
        ref,
        new AbortController().signal,
        data.length,
      );
      await received.dispose();
    });
    expect(uncaught).toEqual([]);
    expect(source.listenerCount("error")).toBe(0);
  });

  it("default autoDestroy source read to end raises no uncaught exception", async () => {
    const cipher = createCipher();
    const clinicId = randomUUID();
    const ref = createRef();
    const data = Buffer.from("default-auto-destroy-payload");
    const source = makeTeardownErrorSource(data);
    const uncaught = await captureUncaught(async () => {
      try {
        const received = await SealedFile.receive(
          source,
          cipher,
          clinicId,
          ref,
          new AbortController().signal,
          data.length,
        );
        await received.dispose();
      } catch {
        // Node 24's async iterator may reject with the teardown error itself.
      }
    });
    expect(uncaught).toEqual([]);
  });

  it("mid-receive abort raises no uncaught exception", async () => {
    const cipher = createCipher();
    const stop = new AbortController();
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source = makeTeardownErrorSource(Buffer.from("aborted-mid-receive"), { stall });
    const uncaught = await captureUncaught(async () => {
      const pending = SealedFile.receive(source, cipher, randomUUID(), createRef(), stop.signal);
      setImmediate(() => {
        stop.abort(new Error("mid_abort"));
        release();
      });
      await expect(pending).rejects.toThrow();
    });
    expect(uncaught).toEqual([]);
  });

  it("mid-receive stream error raises no uncaught exception", async () => {
    const cipher = createCipher();
    const midError = new Error("mid_stream_boom");
    const source = makeTeardownErrorSource(Buffer.from("errored-mid-receive"), { midError });
    const uncaught = await captureUncaught(async () => {
      await expect(
        SealedFile.receive(source, cipher, randomUUID(), createRef(), new AbortController().signal),
      ).rejects.toBe(midError);
    });
    expect(uncaught).toEqual([]);
  });
});
