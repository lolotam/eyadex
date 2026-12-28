import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { PDF_LOOP_YIELD_MS, pdfBackoffMs } from "./pdf-schedule-policy.ts";

/** سقف مؤقّت نود: الرقم الأكبر بيشغّل المؤقّت على طول، فيبقى النوم المطلوب دوران على الفاضي. */
const PDF_SLEEP_MAX_MS = 2_147_483_647;

/** مؤقّتات الحلقة؛ نقطتها القابلة للحقن هي اللي بتخلّي الاختبارات تمشي الوقت من غير انتظار. */
export interface PdfTimers {
  /**
   * بينفّذ `run` مرة واحدة بعد `delayMs`.
   *
   * @param delayMs التأخير بالمللي ثانية
   * @param run بداية اللفّة الجاية
   * @returns دالة إلغاء؛ تكرارها آمن
   */
  after(delayMs: number, run: () => void): () => void;
}

/** المؤقّتات الحقيقية: `setTimeout` وإلغاؤه بيمسح المؤقّت مرة واحدة بس. */
export const PDF_TIMERS: PdfTimers = {
  after(delayMs, run) {
    const handle = setTimeout(run, delayMs);
    // A waiting turn never holds the process open on its own.
    handle.unref();
    let cancelled = false;
    return () => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(handle);
    };
  },
};

/**
 * جواب اللفّة الواحدة:
 * `continue` تنازل قصير عن الدور ثم كمّل، `sleep` انتظار مدّته محدّدة، `backoff` تراجع متزايد
 * بعد فشل، و`stop` نهاية دائمة.
 */
export type PdfTickResult =
  | { readonly kind: "continue" }
  | { readonly kind: "sleep"; readonly delayMs: number }
  | { readonly kind: "backoff" }
  | { readonly kind: "stop" };

/** اعتمادات الحلقة: اللفّة، مبلّغ أخطائها، ومؤقّتاتها الاختيارية. */
export interface PdfLoopDeps {
  /** لفّة واحدة؛ بتاخد إشارة الحلقة عشان تسيب شغلها لما تتوقف. */
  readonly tick: (signal: AbortSignal) => Promise<PdfTickResult>;
  /** بيتنادى بخطأ اللفّة مرة واحدة؛ رميه من هنا ما بيوقّفش الجدولة. */
  readonly onError: (error: unknown) => void;
  readonly timers?: PdfTimers;
}

/**
 * حلقة جدولة واحدة: بتشتغل لفّة ورا لفّة، وبتقف مرة واحدة. عقد مستقل بنفسه، فحلقة بديلة
 * (في الاختبارات أو في التركيب) بتفرض نفسها عليه من غير تحويل.
 */
export interface PdfLoop {
  /** بيجدول أول لفّة؛ التكرار أو النداء بعد الوقوف ما بيعملش حاجة. */
  start(): void;
  /** بيقفل الحلقة نهائيًا وبيستنى اللفّة الشغّالة تحسم. */
  stop(): Promise<void>;
}

/**
 * حلقة الجدولة المشتركة لمسار فواتير PDF (ADR-0043 §5): لفّة واحدة في الطيران في أي لحظة،
 * والمؤقّت الجاي ما بيسلّح غير بعد ما اللي شغّالة تحسم. البناء كسول: مفيش جدولة غير بعد
 * أول `start()`. التراجع بعد الفشل متزايد وله سقف، و`stop()` بيقفل الحلقة نهائيًا في نفس
 * اللحظة وبيقطع شغل اللفّة الشغّالة بإشارة ثابتة.
 */
class ScheduledPdfLoop implements PdfLoop {
  readonly #deps: PdfLoopDeps;
  readonly #timers: PdfTimers;
  #started = false;
  #stopped = false;
  #failures = 0;
  #cancel: (() => void) | undefined;
  #controller: AbortController | undefined;
  /** بتحلّ لما اللفّة الشغّالة تحسم، أو على طول لو مفيش لفّة شغّالة. */
  #settled: Promise<void> = Promise.resolve();
  #drain: Promise<void> | undefined;

  /**
   * @param deps الاعتمادات
   */
  constructor(deps: PdfLoopDeps) {
    this.#deps = deps;
    this.#timers = deps.timers ?? PDF_TIMERS;
  }

  /**
   * بيجدول أول لفّة على صفر مللي ثانية. التكرار، أو النداء بعد وقوف أو نهاية، ما بيعملش حاجة.
   */
  start(): void {
    if (this.#started) return;
    // Scheduled, never run inside start(): the caller finishes its wiring before any turn.
    this.#started = true;
    this.#schedule(0);
  }

  /**
   * بيقفل الحلقة نهائيًا قبل ما يرجع: بيلغي المؤقّت المنتظر وبيقطع إشارة اللفّة الشغّالة.
   *
   * @returns وعد بيتحلّ لما اللفّة الشغّالة (لو فيها) تحسم؛ نفس الوعد في كل مرة
   */
  stop(): Promise<void> {
    this.#stopped = true;
    this.#cancel?.();
    // Released at once: a repeated stop() neither keeps the closure nor runs it a second time.
    this.#cancel = undefined;
    // The active turn sees its signal stopped and fences what it holds; nothing new ever starts.
    this.#controller?.abort(new PdfCauseError("pdf_lease_aborted"));
    return (this.#drain ??= this.#settled);
  }

  async #run(controller: AbortController): Promise<void> {
    try {
      this.#apply(await this.#deps.tick(controller.signal));
    } catch (error) {
      // A stop cancels its own turn: that rejection is the stop itself and is never reported.
      if (!this.#stopped) this.#fail(error);
    } finally {
      if (this.#controller === controller) this.#controller = undefined;
    }
  }

  /** بيرتّب الجاي على جواب اللفّة. */
  #apply(result: PdfTickResult): void {
    switch (result.kind) {
      case "continue":
        this.#failures = 0;
        this.#schedule(PDF_LOOP_YIELD_MS);
        return;
      case "sleep": {
        const { delayMs } = result;
        // An unusable delay is a fault of the turn and is answered like any other.
        if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > PDF_SLEEP_MAX_MS) {
          this.#fail(new RangeError("pdf_loop_sleep_delay"));
          return;
        }
        this.#failures = 0;
        this.#schedule(delayMs);
        return;
      }
      case "backoff":
        this.#failures += 1;
        this.#schedule(pdfBackoffMs(this.#failures));
        return;
      case "stop":
        // Ends for good: nothing is armed again and start() stays a no-op.
        this.#stopped = true;
    }
  }

  /** خطأ اللفّة: بيتبلّغ مرة واحدة، والتراجع بيزيد عدّده وينتظر وقته. */
  #fail(error: unknown): void {
    this.#report(error);
    this.#schedule(pdfBackoffMs((this.#failures += 1)));
  }

  #report(error: unknown): void {
    try {
      this.#deps.onError(error);
    } catch {
      // A throwing observer must not turn one reported fault into a scheduling fault.
    }
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#cancel = this.#timers.after(delayMs, () => {
      this.#cancel = undefined;
      // A callback already due can still run after stop() cancelled it: it starts nothing then.
      if (this.#stopped) return;
      this.#launch();
    });
  }

  #launch(): void {
    const controller = new AbortController();
    this.#controller = controller;
    // The drain exists before the turn starts: #run reaches the tick's synchronous part before it
    // returns its promise, so a tick calling stop() before its first await would otherwise capture
    // a promise that is already settled, and stop() would return while that tick is still live.
    let settle!: () => void;
    this.#settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    // The pair also observes a rejection nobody awaits, so no turn raises an unhandled rejection.
    void this.#run(controller).then(settle, settle);
  }
}

/** البناء بالاسم اللي العقد سمّاه؛ النوع `PdfLoop` هو العقد المستقل اللي فوق، مش الكلاس نفسه. */
export const PdfLoop = ScheduledPdfLoop;
