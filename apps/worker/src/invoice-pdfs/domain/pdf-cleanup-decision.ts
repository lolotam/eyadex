import { PDF_UNPROVEN_RECHECK_MS } from "./pdf-cleanup-delays.ts";
import type { PdfArtifactState, PdfUploadState } from "./pdf-publication.ts";

const PDF_TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "superseded",
  "expired",
]);

/**
 * يقول هل حالة مهمة PDF نهائية: المهمة مش هترجع تشتغل، فأدلتها ممكن تتنظَّف.
 *
 * الحالات الأربع هي اللي القاعدة بتعتبرها نهائية في `invoice_pdf_job_guard` (0077)؛ أي
 * نص تاني — ومنهم `ready` — مش نهائي. المقارنة بالنص زي ما هو، بحساسية الحروف.
 *
 * @param status حالة المهمة كما قُرئت من القاعدة
 * @returns `true` لـ `failed` أو `cancelled` أو `superseded` أو `expired` بس
 */
export function isPdfTerminalJobStatus(status: string): boolean {
  return PDF_TERMINAL_JOB_STATUSES.has(status);
}

/**
 * حقائق صف محاولة رفع واحدة كما قُرئت بعد أقفال المعاملة (ADR-0042). كل حقيقة هنا بتتقرأ
 * من القاعدة تحت الأقفال، والوقتان (`due` و`deadlinePassed`) بيتقارنوا بساعة القاعدة.
 */
export interface PdfUploadCleanupFacts {
  /** حالة المحاولة المخزّنة. */
  readonly state: PdfUploadState;
  /** `writer_stopped_at` مختم: الـ PUT الواحد اتأكد، أو ما اتبعتش أصلًا. */
  readonly writerStopped: boolean;
  /** المهمة `running` عند محاولة هذا الصف وسياجه: ممكن لسه بيكتب تحته. */
  readonly liveAttempt: boolean;
  /** حالة المهمة نهائية (`isPdfTerminalJobStatus`). */
  readonly jobTerminal: boolean;
  /** حالة الأثر اللي بيرجع للمحاولة، أو `null` لو مفيش أثر ليها. */
  readonly artifact: PdfArtifactState | null;
  /** `cleanup_due_at` فاضي أو ما عداش: الصف بسبب يتدقَّق دلوقتي. */
  readonly due: boolean;
  /** مهلة الرفع (`upload_deadline_at`) عدت. */
  readonly deadlinePassed: boolean;
}

/**
 * سبب ترك صف محاولة من غير أي كتابة. `inconsistent` شكل القاعدة هترفض تحذفه أو مالوش
 * معنى؛ `missing` الصف مش مرئي تحت نطاق العيادة. الاتنين بيتحسبوا شذوذ في المسح.
 */
export type PdfCleanupLeaveReason =
  "final" | "waiting" | "live" | "live_artifact" | "inconsistent" | "missing";

/** قرار الخطوة المقفولة لمحاولة رفع واحدة: انتقال واحد على الأكثر. */
export type PdfUploadCleanupDecision =
  | { readonly kind: "delete" }
  | { readonly kind: "retire_and_delete" }
  | { readonly kind: "resume" }
  | { readonly kind: "unproven" }
  | { readonly kind: "leave"; readonly reason: PdfCleanupLeaveReason };

/**
 * قرار تنظيف صف محاولة رفع واحدة من حقائقه (جدول عقد P4b-3c)، من غير ما تلمس حاجة.
 *
 * بوابة الحذف هي دليل توقف الكاتب: صف من غير `writer_stopped_at` عمره ما بيتنقل `deleting`
 * وما بيتحذفش له كائن، لأن المخزن مش بيقدم سياج، ونهاية مهلة أو إجهاض أو خروج العملية
 * مش بتثبت إن الـ PUT ما تركش كائن أو مش هينزل واحد متأخر. الصف ده بيتنعَد له (`unproven`)
 * بدل ما يتحذف.
 *
 * الأشكال اللي القاعدة بترفض تحذفها، أو اللي مفيش كتابة من الخطوة بتوصلها، بتسيبها
 * `inconsistent`: صف `unknown` مختم ورا أثر `ready` (`invoice_pdf_upload_cleanup_guard`
 * بيرفضه)، وصف `published` من غير الختم (قيد `writer_stopped_at`)، وصف `allocated` مختم.
 * الختم على صف `allocated` مفيش حاجة بتكتبه النهاردة، بس القرار ما بيعتمدش على ده:
 * إعادة الفحص (`scheduleRecheck` في `persistence/pg-pdf-cleanup-advance.ts`) بتكتب الصفوف
 * غير المختمة بس، فقرار `unproven` لصف مختم كان هيكتب جملة ما بتماثلش أي صف وترجّع
 * `TypeError`. الجملة دي كانت هتفشّل مسح العيادة كلها عند الصف ده كل زيارة، فالقرار
 * بيقف قبلها ويحسبه شذوذ.
 *
 * @param facts الحقائق كما قُرئت بعد الأقفال
 * @returns القرار: `delete` أو `retire_and_delete` أو `resume` أو `unproven` أو `leave` بسبب واحد
 */
export function pdfUploadCleanupDecision(facts: PdfUploadCleanupFacts): PdfUploadCleanupDecision {
  switch (facts.state) {
    case "deleted":
      return { kind: "leave", reason: "final" };
    case "deleting":
      return facts.due ? { kind: "resume" } : { kind: "leave", reason: "waiting" };
    case "allocated":
      // The recheck writes only unstamped rows: a stamped one has no write the step could reach.
      if (facts.writerStopped) return { kind: "leave", reason: "inconsistent" };
      if (facts.liveAttempt) return { kind: "leave", reason: "live" };
      // The recheck leaves the row `allocated` with a time ahead, and a visit of its job for a
      // sibling would slide that forward and count the row again, so only a due row is sent to it.
      return facts.due && facts.deadlinePassed
        ? { kind: "unproven" }
        : { kind: "leave", reason: "waiting" };
    case "unknown":
      if (facts.writerStopped) {
        // The database refuses this deletion: its guard keeps a ready artifact's upload.
        return facts.artifact === "ready"
          ? { kind: "leave", reason: "inconsistent" }
          : { kind: "delete" };
      }
      if (facts.liveAttempt) return { kind: "leave", reason: "live" };
      return facts.due ? { kind: "unproven" } : { kind: "leave", reason: "waiting" };
    case "uploaded":
      if (facts.liveAttempt) return { kind: "leave", reason: "live" };
      return facts.writerStopped && facts.artifact === null
        ? { kind: "delete" }
        : { kind: "leave", reason: "inconsistent" };
    case "published":
      // The CHECK on writer_stopped_at refuses this row before any artifact is read.
      if (!facts.writerStopped) return { kind: "leave", reason: "inconsistent" };
      if (facts.artifact === "ready") {
        return facts.jobTerminal
          ? { kind: "retire_and_delete" }
          : { kind: "leave", reason: "live_artifact" };
      }
      return facts.artifact === "expired"
        ? { kind: "delete" }
        : { kind: "leave", reason: "inconsistent" };
  }
}

/** حقائق أثر واحد مستحق للانتهاء كما قُرئت بعد أقفال معاملة الانتهاء. */
export interface PdfExpiryFacts {
  /** حالة المهمة المالكة للأثر. */
  readonly jobStatus: string;
  /** `ready_until` بتاع المهمة يساوي `expires_at` بتاع الأثر: مرآة التأجير سليمة. */
  readonly mirrorMatches: boolean;
  /** حالة محاولة الرفع اللي نشرت الأثر. */
  readonly uploadState: PdfUploadState;
  /** حالة الأثر. */
  readonly artifactState: PdfArtifactState;
  /** `expires_at` ما عداش بساعة القاعدة. */
  readonly due: boolean;
}

/** شذوذ يمنع انتهاء أثر؛ كل واحد بيتحسب من غير أي كتابة. */
export type PdfExpiryAnomaly = "job_not_ready" | "mirror_mismatch" | "upload_not_published";

/**
 * قرار انتهاء أثر واحد: بينتهي (`expire`)، أو ما عاشش معنى للانتهاء (`gone`)، أو شذوذ
 * بسبب واحد من غير أي كتابة.
 */
export type PdfExpiryDecision =
  | { readonly kind: "expire" }
  | { readonly kind: "gone" }
  | { readonly kind: "anomaly"; readonly reason: PdfExpiryAnomaly };

/**
 * قرار انتهاء أثر من حقائقه، والفحوص بالترتيب: الأثر لازم يفضل `ready` ومستحق وإلا `gone`؛
 * المهمة لازم تكون `ready`؛ مرآة `ready_until` لازم تطابق؛ ومحاولة الرفع لازم تكون `published`.
 * أول فحص بيخلّف هو اللي بيقرر، فالشذوذ بيتذكَّر بأسبابه وما بيتصلَّحش من هنا.
 *
 * @param facts الحقائق كما قُرئت بعد الأقفال
 * @returns `expire` أو `gone` أو شذوذ بسبب واحد
 */
export function pdfExpiryDecision(facts: PdfExpiryFacts): PdfExpiryDecision {
  if (facts.artifactState !== "ready" || !facts.due) return { kind: "gone" };
  if (facts.jobStatus !== "ready") return { kind: "anomaly", reason: "job_not_ready" };
  if (!facts.mirrorMatches) return { kind: "anomaly", reason: "mirror_mismatch" };
  if (facts.uploadState !== "published") {
    return { kind: "anomaly", reason: "upload_not_published" };
  }
  return { kind: "expire" };
}

/** حقائق محاولة رفع واحدة كما بيقولها حكم الموعد، من غير هوية ولا مفتاح. */
export interface PdfMarkerUploadFacts {
  /** حالة المحاولة؛ `deleted` مش بيدخل في الحساب. */
  readonly state: PdfUploadState;
  /** موعد التنظيف المخزّن، أو `null`. */
  readonly cleanupDueAt: Date | null;
  /** مهلة الرفع؛ بتُستخدم للمحاولة `allocated` من غير موعد تنظيف. */
  readonly uploadDeadlineAt: Date;
  /** الخطوة المقفولة بتسيب المحاولة دي `inconsistent` على الحقائق اللي التسوية بتقراها. */
  readonly inconsistent: boolean;
}

/**
 * أقرب وقت ممكن تغيّر فيه زيارة تانية حاجة لمهمة نهائية، أو `null` لو مفيش حاجة تنتظر.
 *
 * مفيش محاولات أو كلها `deleted` يعني `null`. غير كده، أقرب وقت بين المحاولات اللي مش
 * `deleted`: للمحاولة `allocated` موعد تنظيفها أو مهلة رفعها؛ لأي حالة تانية موعد تنظيفها
 * أو `now` لو مفيش. وقت فات (أقرب من `now`) بيرجع `now` نفسه، فالمهمة ما بتتدقَّقش على
 * موعد قديم كل زيارة.
 *
 * المحاولة `inconsistent` هي الاستثناء على «الساعة لو الوقت فات»: مفيش زيارة بتغيّر فيها
 * حاجة، فبدل ما مهمتها تيجي كل مسح، وقتها `now` زائد `PDF_UNPROVEN_RECHECK_MS`.
 *
 * الدالة ما بتقرا ساعة ولا بيئة وما بتغيّر أي حاجة من اللي اتدّت لها؛ وبترجّع نفس نسخة
 * `Date` اللي اتختارت، فالمُحوّل يقدر يرجّع لنص القاعدة الأصلي بالهوية دي.
 *
 * @param uploads حقائق محاولات المهمة
 * @param now عيّنة ساعة القاعدة تحت قفل المهمة
 * @returns أقرب وقت: نفس النسخة اللي اتختارت من `uploads`، أو `now` نفسه، أو نسخة جديدة
 *   للاستثناء؛ أو `null` لو مفيش محاولة بتستاهل زيادة تانية
 */
export function pdfJobMarkerDueAt(
  uploads: readonly PdfMarkerUploadFacts[],
  now: Date,
): Date | null {
  let earliest: Date | null = null;
  for (const upload of uploads) {
    if (upload.state === "deleted") continue;
    const candidate = upload.inconsistent
      ? new Date(now.getTime() + PDF_UNPROVEN_RECHECK_MS)
      : (upload.cleanupDueAt ?? (upload.state === "allocated" ? upload.uploadDeadlineAt : now));
    if (earliest === null || candidate.getTime() < earliest.getTime()) earliest = candidate;
  }
  if (earliest === null) return null;
  return earliest.getTime() < now.getTime() ? now : earliest;
}
