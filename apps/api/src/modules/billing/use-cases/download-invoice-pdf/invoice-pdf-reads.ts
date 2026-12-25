/**
 * مقعد قراءة واحد: إشارته بتتلغي من إيقاف التشغيل، و`release()` بيفك المقعد اللي هوخده.
 */
export interface InvoicePdfRead {
  readonly signal: AbortSignal;
  release(): void;
}

// Two object reads per process, not per clinic or per request (ADR-0044 §5): each one holds a bounded
// buffer and a ciphertext spool on disk while it verifies, and a third queues for neither.
const SLOTS = 2;

interface OutstandingRead {
  readonly controller: AbortController;
  released: boolean;
}

/** خيارات `InvoicePdfReads`: النداء الثابت اللي بيتنادي مرة واحدة أول ما القفل يشتغل. */
export interface InvoicePdfReadsOptions {
  readonly onCleanupFailure?: (() => void) | undefined;
}

/**
 * مقعدين لقراءة كائنات الـ PDF في العملية كلها (ADR-0044 §5): مافيش طابور، والتالت بيرجع `null`.
 * والقفل (`latched`) اللي بيوقف كل قراءة جديدة لما القارئ ما يقدرش يشيل ملفه المؤقت، و`drain()`
 * اللي بيلغي القراءات الشغالة ويستنى تنظيفها قبل ما قاعدة البيانات تتقفل.
 */
export class InvoicePdfReads {
  readonly #outstanding = new Set<OutstandingRead>();
  readonly #onCleanupFailure: (() => void) | undefined;
  #latched = false;
  #draining: Promise<void> | undefined;
  #drained: (() => void) | undefined;

  constructor(options: InvoicePdfReadsOptions = {}) {
    this.#onCleanupFailure = options.onCleanupFailure;
  }

  /** القفل شغال: كل قراءة `ready` بعد كده بتترفض من غير ما تلمس المخزن، لحد ما التشغيل يتعاد. */
  get latched(): boolean {
    return this.#latched;
  }

  /**
   * بيشغّل القفل من غير تكرار: أول تحويل بس هو اللي بيتنادي فيه `onCleanupFailure`، بشكل متزامن.
   * القفل بيتشغل الأول: لو النداء رمى، القراءات بتفضل متوقفة.
   */
  latchCleanupFailure(): void {
    if (this.#latched) return;
    // The latch is set first: a callback that throws must not leave the process reading.
    this.#latched = true;
    this.#onCleanupFailure?.();
  }

  /**
   * بياخد مقعد بشكل متزامن، أو بيرجع `null` لو المقعدين مشغولين أو الإيقاف ابتدى. القفل مش بيتفحص
   * هنا: الـ use case هو اللي بيرفض قبله.
   *
   * @returns مقعد وإشارته، أو `null`
   */
  acquire(): InvoicePdfRead | null {
    if (this.#draining !== undefined || this.#outstanding.size >= SLOTS) return null;
    const read: OutstandingRead = { controller: new AbortController(), released: false };
    this.#outstanding.add(read);
    return Object.freeze({
      signal: read.controller.signal,
      release: () => {
        if (read.released) return;
        read.released = true;
        this.#outstanding.delete(read);
        if (this.#outstanding.size === 0) this.#drained?.();
      },
    });
  }

  /**
   * بيقفل القراءات الجديدة وبيلغي إشارة كل قراءة شغالة، وبيرجع وعد بيخلص لما كل مقعد يتفك. الشغل
   * المتعلق بالقاعدة عمره ما بيتسيب لوحده.
   *
   * @returns وعد بيخلص بعد ما كل القراءات تتنظف وتفك مقاعدها
   */
  drain(): Promise<void> {
    if (this.#draining === undefined) {
      // New reads stop first: the promise exists before any abort listener runs, so a listener can never
      // take a slot that nothing would release. Then the outstanding reads are cancelled over a snapshot,
      // and nothing is detached.
      this.#draining = new Promise<void>((resolve) => {
        this.#drained = resolve;
      });
      for (const read of [...this.#outstanding]) read.controller.abort();
      if (this.#outstanding.size === 0) this.#drained?.();
    }
    return this.#draining;
  }
}
