import { PDF_HEARTBEAT_INTERVAL_MS } from "./domain/pdf-job-budget.ts";
import { PdfCauseError } from "./domain/pdf-artifact.ts";
import type { PdfFenceAnswer, PdfJobFence, PdfJobStore } from "./ports/pdf-job-store.ts";

/** ليه النبضات وقفت: ضياع التأجير، أو خطأ في القاعدة. */
export type PdfHeartbeatOutcome = "lost_lease" | "db_error";

/**
 * نبضات مسلسلة لمحاولة واحدة: نبضة واحدة في الطيران في أي لحظة، والتالية ما بتتجدول غير بعد
 * ما السابقة ترجع، فمفيش طابور نبضات بيتراكم وقت الانقطاع. مؤقت واحد مسلّح في أي لحظة بالكثير:
 * النبضة اللي بتبدأ من `check()` بياخد مكان الدورية، فالمؤقت المسلّح بيتشال وهي بتبدأ والنبضة
 * الناجحة بتسلّح واحد بعد فاصل من رجوعها؛ فبعد نبضة بطلب، الدورية الجاية بتيجي بعد فاصل واحد مش
 * في ميعاد البناء الأصلي.
 *
 * أول نبضة دورية بعد فاصل واحد من البناء. `lost_lease` أو خطأ بيوقفوا الجدولة وبيوقفوا شغل
 * المحاولة عبر `controller` برمز ثابت. `check()` بيشترك في النبضة الجارية أو بينفذ واحدة دلوقتي،
 * وبيستخدم قبل الشغل غير الرجعي. `stop()` بيمسح المؤقت وما بيرجعش غير بعد ما النبضة الجارية
 * تحسم، فالكتابة النهائية ما بتبداش وعليها نبضة في الطيران؛ وبعده لا المؤقت ولا `check()` بيبدأ
 * نبضة.
 */
export class PdfJobHeartbeat {
  readonly #store: Pick<PdfJobStore, "heartbeat">;
  readonly #fence: PdfJobFence;
  readonly #controller: AbortController;
  readonly #intervalMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight: Promise<PdfFenceAnswer> | null = null;
  #stopped = false;
  #outcome: PdfHeartbeatOutcome | null = null;
  #failure: PdfCauseError | null = null;

  /**
   * @param store مخزن النبضات
   * @param fence سياج المحاولة الكامل
   * @param controller متحكّم شغل المحاولة؛ بيتوقف برمز ثابت لما النبضات تقرر الوقوف
   * @param intervalMs الفاصل بين نبضة والتالية؛ عدد صحيح آمن موجب
   * @throws TypeError لو الفاصل مش عدد صحيح آمن موجب
   */
  constructor(
    store: Pick<PdfJobStore, "heartbeat">,
    fence: PdfJobFence,
    controller: AbortController,
    intervalMs: number = PDF_HEARTBEAT_INTERVAL_MS,
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
      throw new TypeError("invalid_pdf_heartbeat_interval");
    }
    this.#store = store;
    this.#fence = fence;
    this.#controller = controller;
    this.#intervalMs = intervalMs;
    this.#schedule();
  }

  /** سبب توقف النبضات حتى الآن، أو `null` ما دامت شغّالة. */
  get outcome(): PdfHeartbeatOutcome | null {
    return this.#outcome;
  }

  /**
   * فحص الحيوية: بيشترك في النبضة الجارية وإلا بينفذ واحدة دلوقتي، وبيرجع جوابها؛ النبضة اللي
   * بتبدأ هنا بياخد مكان المؤقت الدوري المسلّح.
   *
   * @returns جواب المخزن؛ `lost_lease` لو التأجير ضاع
   * @throws PdfCauseError بـ `pdf_db_unavailable` لو النبضة رمت؛ نفس السبب اللي المحاولة اتوقفت بيه
   * @throws PdfCauseError بـ `pdf_lease_aborted` بعد `stop()` لو مفيش سبب وقوف اتحدد
   */
  check(): Promise<PdfFenceAnswer> {
    if (this.#inFlight !== null) return this.#inFlight;
    if (this.#outcome === "lost_lease") return Promise.resolve({ kind: "lost_lease" });
    // After a stop no new beat touches the database: the answer repeats what already stopped the attempt.
    if (this.#outcome === "db_error") return Promise.reject(this.#failure);
    // A plain stop set no failure to repeat, so the attempt's own fixed reason answers instead.
    if (this.#stopped) return Promise.reject(new PdfCauseError("pdf_lease_aborted"));
    return this.#runBeat();
  }

  /** يمسح المؤقت وينتظر النبضة الجارية تحسم؛ بعده لا المؤقت ولا `check()` بيبدأ نبضة. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearTimer();
    const pending = this.#inFlight;
    if (pending !== null)
      await pending.then(
        () => undefined,
        () => undefined,
      );
  }

  #schedule(): void {
    if (this.#stopped || this.#outcome !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      // `stop()` and `#fail()` clear the timer, yet a callback already due in this timers phase
      // still runs: it must start nothing on a stopped heartbeat.
      if (this.#stopped || this.#outcome !== null) return;
      void this.#runBeat();
    }, this.#intervalMs);
    this.#timer.unref();
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #runBeat(): Promise<PdfFenceAnswer> {
    if (this.#inFlight !== null) return this.#inFlight;
    // The beat that starts now takes the place of the periodic one, so one timer is armed at most.
    this.#clearTimer();
    const beat = this.#beat();
    this.#inFlight = beat;
    const clear = () => {
      if (this.#inFlight === beat) this.#inFlight = null;
    };
    // The clearing pair also observes a rejection nobody awaits (a periodic beat that hit a database fault).
    beat.then(clear, clear);
    return beat;
  }

  async #beat(): Promise<PdfFenceAnswer> {
    let answer: PdfFenceAnswer;
    try {
      answer = await this.#store.heartbeat(this.#fence);
    } catch (error) {
      this.#fail("db_error", new PdfCauseError("pdf_db_unavailable", { cause: error }));
      throw this.#failure!;
    }
    if (answer.kind === "lost_lease") {
      this.#fail("lost_lease", new PdfCauseError("pdf_lease_lost"));
      return answer;
    }
    this.#schedule();
    return answer;
  }

  #fail(outcome: PdfHeartbeatOutcome, reason: PdfCauseError): void {
    this.#outcome = outcome;
    this.#failure = reason;
    this.#clearTimer();
    this.#controller.abort(reason);
  }
}
