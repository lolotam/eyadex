import { PDF_LOG_COUNT_MAX } from "./pdf-schedule-policy.ts";
import type {
  PdfEvidenceOverview,
  PdfEvidenceProbe,
  PdfEvidenceProbeStore,
} from "./ports/pdf-evidence-probes.ts";

/**
 * حصيلة دورة مسبار كاملة حوالين كل العيادات: أعداد وأقدم سن بس، فالسطر اللي بيتسجَّل منها
 * ما بيوصّلش بيانات عيادة.
 */
export interface PdfProbeTotals {
  /** العيادات اللي قراءتيهم خلصوا واتعدّوا. */
  readonly clinicsVisited: number;
  /** زيارات رفضت لسبب غير وقوف المشرف. */
  readonly clinicsFailed: number;
  /** الصفوف اللي القاعدة بترجعها في `unproven`، مجموع على العيادات. */
  readonly unproven: number;
  /** عمر أقدم صف منهم بالثواني لحظة `finish()`؛ صفر لو مفيش ولا لو الساعة راجعة ورا. */
  readonly oldestUnprovenAgeSeconds: number;
  /** مهام `ready` ما وراهاش أثر `ready`، مجموع على العيادات. */
  readonly readyJobWithoutArtifact: number;
  /** محاولات الرفع اللي القاعدة بتسيبها `inconsistent`، مجموع على العيادات. */
  readonly inconsistentUploads: number;
  /** إن عدد اتقصّ عند السقف. */
  readonly capped: boolean;
}

/** أعداد العيادة الواحدة بعد التحقق منها؛ من هنا التجميع ما بيرمي. */
interface PdfClinicFacts {
  readonly unproven: number;
  /** أقدم `created_at` بالمللي ثانية بين الصفوف غير المثبتة، أو `null` لو مفيش صف. */
  readonly oldestMs: number | null;
  readonly readyJobWithoutArtifact: number;
  readonly inconsistentUploads: number;
}

/**
 * بيرفض العدد اللي مش عدد صحيح آمن من صفر لفوق: المخزن بيجاوب بعدود القاعدة، وأي شكل تاني خلل في
 * المحوّل يبان أحسن من إن يتعامل كأنه صفر.
 *
 * @param count العدد كما جا من المخزن
 * @returns نفس العدد بعد التحقق
 * @throws RangeError برمز `invalid_pdf_probe_count` لو العدد سالب أو كسري أو مش آمن
 */
function pdfProbeCount(count: number): number {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError("invalid_pdf_probe_count");
  }
  return count;
}

/**
 * بيتحقق من إجابة العيادة كلها ويحوّلها لأعداد قبل ما أي حاجة تتجمّع: الأعداد الثلاثة عدد
 * صحيح آمن من صفر لفوق، والعمر مع التاريخ لازم يتوافقوا (مفيش صفوف يبقى مفيش سن، وفيه صفوف يبقى
 * السن تاريخ صالح). السن بيتخزّن رقم مش `Date`.
 *
 * @param overview نظرة العيادة على الصفوف غير المثبتة
 * @param probe عددي شذوذ العيادة
 * @returns أعداد العيادة بعد التحقق
 * @throws RangeError برمز `invalid_pdf_probe_count` لو أحد الأعداد مش عدد صحيح آمن موجب
 * @throws RangeError برمز `invalid_pdf_probe_date` لو العمر والتاريخ مش متوافقين
 */
function readClinicFacts(overview: PdfEvidenceOverview, probe: PdfEvidenceProbe): PdfClinicFacts {
  const unproven = pdfProbeCount(overview.unproven);
  const readyJobWithoutArtifact = pdfProbeCount(probe.readyJobWithoutArtifact);
  const inconsistentUploads = pdfProbeCount(probe.inconsistentUploads);
  const { oldestUnprovenAt } = overview;
  if (unproven === 0) {
    if (oldestUnprovenAt !== null) throw new RangeError("invalid_pdf_probe_date");
    return { unproven, oldestMs: null, readyJobWithoutArtifact, inconsistentUploads };
  }
  // The instance check comes first: an invalid date still answers getTime(), with NaN.
  if (!(oldestUnprovenAt instanceof Date) || !Number.isFinite(oldestUnprovenAt.getTime())) {
    throw new RangeError("invalid_pdf_probe_date");
  }
  return {
    unproven,
    oldestMs: oldestUnprovenAt.getTime(),
    readyJobWithoutArtifact,
    inconsistentUploads,
  };
}

/**
 * مرّة مسبار واحدة حوالين كل العيادات (ADR-0043 §5): قراءة بس، ما بتكتب حاجة. بتجمع عيادة ورا
 * عيادة، وفي آخر الدورة `finish()` بيسلّم الحصيلة ويصفّر كل حاجة لمرّة جديدة.
 *
 * زيارة العيادة بتتعدّ في الحصيلة بس بعد ما قراءتيها يخلصوا كويس: إجابة شكلها غلط بتترفض
 * كلها من غير ما تلمّس المجموع (وبتتعدّ فشل)، ووقوف المشرف في النص ما بيتعدّش فشل عيادة.
 */
export class PdfProbePass {
  readonly #store: PdfEvidenceProbeStore;
  readonly #wallNow: () => number;
  #clinicsVisited = 0;
  #clinicsFailed = 0;
  #unproven = 0;
  #readyJobWithoutArtifact = 0;
  #inconsistentUploads = 0;
  #oldestUnprovenMs: number | null = null;
  #capped = false;

  /**
   * @param store مسبارات العيادة؛ القراءتين بيتنادوا بالترتيب لكل عيادة
   * @param wallNow ساعة الحائط بالمللي ثانية: عمر أقدم صف بيتحسب منها في `finish()`
   */
  constructor(store: PdfEvidenceProbeStore, wallNow: () => number) {
    this.#store = store;
    this.#wallNow = wallNow;
  }

  /**
   * زيارة عيادة واحدة: `overview` الأول ثم `probe`. الإشارة بتتفحص قبل أول قراءة وبين
   * القراءتين وبعدها، فالمشرف لما يوقف ما بيبداش قراءة جديدة.
   *
   * @param clinicId معرّف العيادة
   * @param signal إيقاف المشرف
   * @returns لما العيادة تتعدّ في الحصيلة
   * @throws سبب الإشارة لو المشرف وقّف الزيارة؛ دي ما بتتعدّش فشل عيادة
   * @throws RangeError لو شكل إجابة المخزن غلط، وأي خطأ تاني من المخزن كما هو؛ الاتنين بيتعدّوا فشل
   */
  async visit(clinicId: string, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      const overview = await this.#store.overview(clinicId);
      signal.throwIfAborted();
      const probe = await this.#store.probe(clinicId);
      signal.throwIfAborted();
      // Checked whole before anything is counted: a bad answer leaves the pass as it was.
      const facts = readClinicFacts(overview, probe);
      this.#unproven = this.#sum(this.#unproven, facts.unproven);
      this.#readyJobWithoutArtifact = this.#sum(
        this.#readyJobWithoutArtifact,
        facts.readyJobWithoutArtifact,
      );
      this.#inconsistentUploads = this.#sum(this.#inconsistentUploads, facts.inconsistentUploads);
      // Only the oldest one is kept: a pass reports an age, never a row.
      if (facts.oldestMs !== null) {
        this.#oldestUnprovenMs =
          this.#oldestUnprovenMs === null
            ? facts.oldestMs
            : Math.min(this.#oldestUnprovenMs, facts.oldestMs);
      }
      this.#clinicsVisited = this.#sum(this.#clinicsVisited, 1);
    } catch (error) {
      // A stop cancels its own visit: that rejection is the stop itself, not a clinic that failed.
      if (!signal.aborted) this.#clinicsFailed = this.#sum(this.#clinicsFailed, 1);
      throw error;
    }
  }

  /**
   * بيسلّم حصيلة الدورة ويصفّر كل حاجة، فالنداء اللي بعده يبدأ دورة جديدة فاضية. عمر أقدم
   * صف بيتحسب هنا بساعة الحائط لحظة النداء مش وقت القراءات، والسالب بيتقصّ عند صفر (ساعة
   * راجعة ورا) واللي فوق السقف بيتقصّ ومعاه `capped`.
   *
   * @returns الحصيلة قبل التصفير
   */
  finish(): PdfProbeTotals {
    const oldestMs = this.#oldestUnprovenMs;
    const oldestUnprovenAgeSeconds =
      oldestMs === null
        ? 0
        : this.#sum(0, Math.max(0, Math.floor((this.#wallNow() - oldestMs) / 1_000)));
    const totals: PdfProbeTotals = {
      clinicsVisited: this.#clinicsVisited,
      clinicsFailed: this.#clinicsFailed,
      unproven: this.#unproven,
      oldestUnprovenAgeSeconds,
      readyJobWithoutArtifact: this.#readyJobWithoutArtifact,
      inconsistentUploads: this.#inconsistentUploads,
      capped: this.#capped,
    };
    this.#clinicsVisited = 0;
    this.#clinicsFailed = 0;
    this.#unproven = 0;
    this.#readyJobWithoutArtifact = 0;
    this.#inconsistentUploads = 0;
    this.#oldestUnprovenMs = null;
    this.#capped = false;
    return totals;
  }

  /** جمع تحت السقف؛ `capped` بترتفع بس لو المجموع عدّى السقف، مش لو وصلناه بالظبط. */
  #sum(total: number, incoming: number): number {
    const sum = total + incoming;
    if (sum > PDF_LOG_COUNT_MAX) this.#capped = true;
    return Math.min(sum, PDF_LOG_COUNT_MAX);
  }
}
