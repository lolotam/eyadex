import { PDF_CLINIC_PAGE_MAX, type PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";

/** موضع المؤشّر: عيادة معشّقة، أو لفّة واحدة حوالين نهاية القائمة. */
export type PdfCursorResult =
  { readonly kind: "clinic"; readonly clinicId: string } | { readonly kind: "wrapped" };

/**
 * مؤشّر عيادات مستقل لكل حلقة جدولة (ADR-0043 §5): بيمشي على المعرّفات بترتيب ثابت صفحه ورا
 * صفحه، وبيحتفظ بمكانه بين اللفّات، فالحلقة لما تتنازل عن الدور بتكمّل من الحدّ اللي وقفت عنده.
 * كل حلقة ليها مؤشّرها، فالاستطلاع والمسح ما بيسرقوش مكان بعض.
 *
 * `next()` بيعشّق العيادة من غير ما يستهلكها، و`advance()` بس هي اللي بتحسبها زيارة.
 */
export class PdfClinicCursor {
  readonly #finder: PdfClinicFinder;
  /** مفتاح الصفحة الجاية: آخر معرّف اتزوّر، أو `null` للصفحة الأولى. */
  #after: string | null = null;
  #page: readonly string[] = [];
  #index = 0;
  /** الصفحة قصيرة (أقل من الحدّ)، يعني القائمة خلصت بعدها: الخطوة الجاية لفّة مش قراءة. */
  #lastPage = false;
  #fetching = false;
  /** `next()` سلّم عيادة و`advance()` لسه ما حسبهاش زيارة. */
  #pending = false;

  /**
   * @param finder دليل العيادات؛ بيتنادى لصفحة واحدة في كل مرة
   */
  constructor(finder: PdfClinicFinder) {
    this.#finder = finder;
  }

  /**
   * بيعشّق العيادة الجاية من غير ما يستهلكها: التكرار قبل `advance()` بيرجّع نفس العيادة، ولا
   * قراءة بتتكرار. الصفحة القصيرة بتلُفّ من غير قراءة زيادة، والفاضية من الأول بتلُفّ مرّة
   * واحدة والنداء اللي بعده بس هو اللي يقرا تاني.
   *
   * @param signal إيقاف الحلقة؛ بيتفحص قبل أي ردّ (عيادة معشّقة، لفّة، أو قراءة) وبعد القراءة
   * @returns العيادة المعشّقة، أو `wrapped` مرّة واحدة في آخر القائمة
   * @throws Error برمز `pdf_cursor_busy` لو قراءة صفحة لسه شغّالة
   * @throws سبب الإشارة لو واقفة، وخطأ الدليل كما هو (ومكانه بيفضل محفوظ)
   */
  async next(signal: AbortSignal): Promise<PdfCursorResult> {
    if (this.#fetching) throw new Error("pdf_cursor_busy");
    // One gate in front of every answer: a stopped loop takes no clinic and consumes no wrap.
    signal.throwIfAborted();
    const buffered = this.#page[this.#index];
    if (buffered !== undefined) {
      this.#pending = true;
      return { kind: "clinic", clinicId: buffered };
    }
    if (this.#lastPage) return this.#wrap();
    const page = await this.#fetch();
    // Kept even when the wait was stopped: the next live call resumes from it without a second read.
    this.#commit(page);
    // After the commit, so a stopped read is kept but hands out nothing `advance()` may count.
    signal.throwIfAborted();
    return this.#peek();
  }

  /**
   * بيثبّت زيارة العيادة المعشّقة ويحرّك مفتاح الصفحة عليها؛ ما بيقرا صفحة ولا بيرجع حاجة.
   *
   * @throws Error برمز `pdf_cursor_busy` لو قراءة صفحة لسه شغّالة
   * @throws Error برمز `pdf_cursor_no_clinic` لو مفيش عيادة معشّقة، ولو الصفحة فيها معرّفات تانية
   */
  advance(): void {
    if (this.#fetching) throw new Error("pdf_cursor_busy");
    const clinicId = this.#page[this.#index];
    // Only what `next()` last handed out is a visit: a second advance, or one after a stopped
    // read, names no clinic although the buffer still holds one.
    if (!this.#pending || clinicId === undefined) throw new Error("pdf_cursor_no_clinic");
    this.#pending = false;
    this.#after = clinicId;
    this.#index += 1;
  }

  async #fetch(): Promise<readonly string[]> {
    this.#fetching = true;
    try {
      // A failed read leaves `#after` untouched, so the next call asks for the same page again.
      return await this.#finder.page(this.#after, PDF_CLINIC_PAGE_MAX);
    } finally {
      this.#fetching = false;
    }
  }

  #commit(page: readonly string[]): void {
    this.#page = page;
    this.#index = 0;
    this.#lastPage = page.length < PDF_CLINIC_PAGE_MAX;
  }

  #peek(): PdfCursorResult {
    const clinicId = this.#page[this.#index];
    if (clinicId === undefined) return this.#wrap();
    this.#pending = true;
    return { kind: "clinic", clinicId };
  }

  /** لفّة واحدة: المؤشّر بيرجع للصفحة الأولى، والنداء اللي بعده بس هو اللي بيقراها. */
  #wrap(): PdfCursorResult {
    this.#after = null;
    this.#page = [];
    this.#index = 0;
    this.#lastPage = false;
    this.#pending = false;
    return { kind: "wrapped" };
  }
}
