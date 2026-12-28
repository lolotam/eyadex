import { spawn } from "node:child_process";
import { pdfProcessGroupGone } from "./pdf-process-group.ts";

/** Fixed errors never include document bytes, child stderr, paths or native exception text. */
export class PdfProcessError extends Error {
  constructor(
    readonly code: "pdf_busy" | "pdf_render_failed" | "pdf_size_limit",
    readonly exitCode?: number,
  ) {
    super(code);
    this.name = "PdfProcessError";
  }
}

/** A private resource may remain: this renderer must not accept further work. */
export class PdfCleanupError extends PdfProcessError {
  constructor() {
    super("pdf_render_failed");
  }
}

/** The effective bounds of one process; a caller may only stay at or below the ceiling. */
export type PdfProcessLimits = {
  readonly executionMs: number;
  readonly queueMs: number;
  readonly outputBytes: number;
  readonly cleanupMs: number;
};
const defaults: PdfProcessLimits = {
  executionMs: 5000,
  queueMs: 2000,
  outputBytes: 5 * 1024 * 1024,
  cleanupMs: 1000,
};
const ceiling: PdfProcessLimits = {
  executionMs: 60_000,
  queueMs: 2000,
  outputBytes: 5 * 1024 * 1024,
  cleanupMs: 1000,
};
type Waiter = {
  grant: () => void;
  refuse: (error: PdfProcessError) => void;
  timer: ReturnType<typeof setTimeout>;
};
type PreparedPdfProcess = {
  binary: string;
  args: readonly string[];
  input: Uint8Array;
  dispose?: () => Promise<void>;
};

/** One instance belongs to one renderer: at most two complete process pipelines can run. */
export class MemoryPdfProcess {
  private active = 0;
  private unavailable = false;
  private readonly queue: Waiter[] = [];
  readonly limits: PdfProcessLimits;

  /** Unconfirmed cleanup permanently closes admission, independently of each document's result. */
  get retired(): boolean {
    return this.unavailable;
  }

  constructor(limits: Partial<PdfProcessLimits> = {}) {
    // A frozen copy: the constructor validates these bounds, so no later write may bypass them.
    // An explicitly undefined key keeps its default instead of failing the merge.
    const requested = Object.fromEntries(
      Object.entries(limits).filter(([, value]) => value !== undefined),
    ) as Partial<PdfProcessLimits>;
    this.limits = Object.freeze({ ...defaults, ...requested });
    for (const key of Object.keys(ceiling) as (keyof PdfProcessLimits)[]) {
      if (
        !Number.isInteger(this.limits[key]) ||
        this.limits[key] < 1 ||
        this.limits[key] > ceiling[key]
      ) {
        throw new PdfProcessError("pdf_render_failed");
      }
    }
  }

  async run(
    binary: string,
    args: readonly string[],
    input: Uint8Array | (() => Uint8Array),
  ): Promise<Uint8Array> {
    return this.runPrepared(async () => ({
      binary,
      args,
      input: typeof input === "function" ? input() : input,
    }));
  }

  async runPrepared(prepare: () => Promise<PreparedPdfProcess>): Promise<Uint8Array> {
    await this.acquire();
    const deadline = performance.now() + this.limits.executionMs;
    let dispose: (() => Promise<void>) | undefined;
    let result: Uint8Array | undefined;
    let failed = false;
    let failure: unknown;
    try {
      const prepared = await this.prepareWithinDeadline(prepare);
      dispose = prepared.dispose;
      if (prepared.input.byteLength > 32 * 1024 * 1024)
        throw new PdfProcessError("pdf_render_failed");
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new PdfProcessError("pdf_render_failed");
      result = await this.execute(prepared.binary, prepared.args, prepared.input, remaining);
    } catch (error) {
      if (error instanceof PdfCleanupError) this.unavailable = true;
      failed = true;
      failure = error;
    }
    try {
      if (dispose) await this.disposeWithinDeadline(dispose);
    } catch {
      this.unavailable = true;
      // A size overflow or a sentinel exit stays classified: retrying it can never succeed.
      if (!failed) {
        failed = true;
        failure = new PdfCleanupError();
      }
    } finally {
      this.release();
    }
    if (failed) throw failure;
    return result!;
  }

  private async prepareWithinDeadline(prepare: () => Promise<PreparedPdfProcess>) {
    const pending = Promise.resolve().then(prepare);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Preparation can include uncancellable storage I/O. Do not admit more
        // work while its resources are unconfirmed; clean any late result.
        this.unavailable = true;
        void pending
          .then((late) => late.dispose && this.disposeWithinDeadline(late.dispose))
          .catch(() => undefined);
        reject(new PdfCleanupError());
      }, this.limits.executionMs);
    });
    try {
      return await Promise.race([pending, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async disposeWithinDeadline(dispose: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Promise.race observes late rejection too; timeout never restores admission.
      await Promise.race([
        Promise.resolve().then(dispose),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new PdfCleanupError()), this.limits.cleanupMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private acquire(): Promise<void> {
    if (this.unavailable) return Promise.reject(new PdfCleanupError());
    if (this.active < 2) {
      this.active++;
      return Promise.resolve();
    }
    // Waiting requests retain their models; cap them as well as active children.
    if (this.queue.length >= 2) return Promise.reject(new PdfProcessError("pdf_busy"));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        grant: resolve,
        refuse: (error) => reject(error),
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index !== -1) this.queue.splice(index, 1);
          reject(new PdfProcessError("pdf_busy"));
        }, this.limits.queueMs),
      };
      this.queue.push(waiter);
    });
  }

  private release(): void {
    // Accounting only: a sibling pipeline that poisoned the instance must not turn
    // this call's own outcome into a refusal.
    if (this.unavailable) {
      this.active--;
      for (const waiter of this.queue.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.refuse(new PdfCleanupError());
      }
      return;
    }
    const waiter = this.queue.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.grant();
    } else this.active--;
  }

  private execute(
    binary: string,
    args: readonly string[],
    input: Uint8Array,
    remainingMs: number,
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      // A Linux process group lets one kill cover the Node bridge, Typst and libqpdf helpers.
      const grouped = process.platform === "linux";
      const child = spawn(binary, [...args], {
        env: {},
        cwd: "/",
        detached: grouped,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      let overflow = false;
      const terminateGroup = () => {
        if (child.pid === undefined) return;
        try {
          if (grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // Group disappearance is confirmed after the bridge's close event.
        }
      };
      const stop = () => {
        failed = true;
        chunks.length = 0;
        terminateGroup();
      };
      const timer = setTimeout(stop, remainingMs);
      child.once("error", stop);
      // EPIPE is an ordinary failed render, not an unhandled stream error.
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      child.stdout.on("data", (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > this.limits.outputBytes) {
          overflow = true;
          stop();
        } else chunks.push(chunk);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        // A crashed bridge may leave helpers whose stdout is closed or ignored.
        // A close event reaps the bridge only, so always terminate its group too.
        terminateGroup();
        const cleanup =
          grouped && child.pid !== undefined
            ? pdfProcessGroupGone(child.pid)
            : Promise.resolve(true);
        void cleanup.then((gone) => {
          // A collector/init that does not reap must not permit more native work.
          if (!gone) this.unavailable = true;
          // This pipeline's own outcome decides: a sibling that poisoned the instance
          // must not reject a render this pipeline completed and reaped itself.
          if (failed || code !== 0) {
            chunks.length = 0;
            // An oversize document stays terminal even when its group exit is unconfirmed.
            reject(
              new PdfProcessError(
                overflow ? "pdf_size_limit" : "pdf_render_failed",
                code ?? undefined,
              ),
            );
          } else if (!gone) {
            chunks.length = 0;
            reject(new PdfCleanupError());
          } else resolve(Buffer.concat(chunks, size));
        });
      });
      child.stdin.end(input);
    });
  }
}
