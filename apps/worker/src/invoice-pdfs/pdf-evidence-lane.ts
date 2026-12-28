import { PdfClinicCursor } from "./pdf-clinic-cursor.ts";
import {
  PDF_EVIDENCE_INTERVAL_MS,
  PDF_PROBE_INTERVAL_MS,
  PDF_SCAN_CATEGORIES,
  PDF_SWEEP_CATEGORIES,
  pdfBackoffMs,
  type PdfSweepCategory,
} from "./pdf-schedule-policy.ts";
import type { PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";
import type { PdfScanReport } from "./scan-pdf-evidence.ts";
import type { PdfSweepReport } from "./sweep-pdf-evidence.ts";

/**
 * المسارات العشرة بالترتيب الثابت اللي المجدول بيتناوب عليهم (ADR-0043 §5): مراحل المسح، ثم
 * قوائم الفحص المستقل، ثم مسبار الشذوذ. كل مسار له مؤشّر ودورة خاصين بيه، فعيادة واحدة
 * تقيلة أو فاشلة ما بتأخّرش غير مسارها.
 */
export const PDF_EVIDENCE_LANES = [
  ...PDF_SWEEP_CATEGORIES,
  ...PDF_SCAN_CATEGORIES,
  "probe",
] as const;

/** مسار واحد من مسارات الأدلة: مرحلة مسح، أو قائمة فحص مستقل، أو المسبار. */
export type PdfEvidenceLaneCategory = (typeof PDF_EVIDENCE_LANES)[number];

/**
 * مسار واحد وجدولته. الأعداد هنا حقول بتتغيّر، مش خصائص محسوبة: الجدول هو اللي بيحرّكها
 * لفّة ورا لفّة، والدوال اللي تحت هي اللي بتحسم منها ميعاد الدور الجاي.
 */
export interface PdfEvidenceLane {
  readonly category: PdfEvidenceLaneCategory;
  /** مؤشّر العيادات الخاص بالمسار؛ مستقل عن كل مسار تاني. */
  readonly cursor: PdfClinicCursor;
  /** ميعاد الدور الجاي على ساعة `monotonicNow`؛ لما يوصل، المسار بياخد دوره في التناوب. */
  dueAt: number;
  /** بداية الدورة الحالية: الفاصل بين الدورات بيتحسب منها، مش من آخر الدورة. */
  cycleStartedAt: number;
  /** زيارات الدورة الحالية اللي رجعت بصفحة، واللي رفضت. بيتصفّروا في آخر كل دورة. */
  succeeded: number;
  failed: number;
  /** الدورات اللي فشلت كلها وقراءات الصفحات الفاشلة ورا بعض؛ بيزيد التراجع معاه. */
  failures: number;
  /** الدورة شافت صفحة مليانة اتحرّكت: اللي بعدها تبدأ على طول بدل ما تستنى الفاصل. */
  behind: boolean;
}

/**
 * يبني مسارًا مستحق من أول لحظة: المؤشّر على الصفحة الأولى، وميعاد دوره وبداية دورته على
 * اللحظة `nowMs`.
 *
 * @param category اسم المسار من `PDF_EVIDENCE_LANES`
 * @param finder دليل العيادات؛ بيتنادى من المؤشّر لصفحة واحدة في كل مرة
 * @param nowMs الآن بالمللي ثانية على ساعة `monotonicNow`
 * @returns المسار قبل أول دور ليه
 */
export function createPdfEvidenceLane(
  category: PdfEvidenceLaneCategory,
  finder: PdfClinicFinder,
  nowMs: number,
): PdfEvidenceLane {
  return {
    category,
    cursor: new PdfClinicCursor(finder),
    dueAt: nowMs,
    cycleStartedAt: nowMs,
    succeeded: 0,
    failed: 0,
    failures: 0,
    behind: false,
  };
}

/**
 * بيقول هل المسار ده مرحلة مسح (زائره `sweepPage`)؛ لو لأ، فهو إمّا قائمة فحص مستقل أو
 * المسبار.
 *
 * @param category اسم المسار كما اتدى
 * @returns `true` لو الاسم من `PDF_SWEEP_CATEGORIES`
 */
export function isPdfSweepLane(category: PdfEvidenceLaneCategory): category is PdfSweepCategory {
  return (PDF_SWEEP_CATEGORIES as readonly string[]).includes(category);
}

/**
 * الفاصل بين بداية دورة وبداية اللي بعدها لمسار واحد، بالمللي ثانية: المسبار كل ربع ساعة،
 * وكل مسار تاني كل دقيقة.
 *
 * @param category اسم المسار
 * @returns `PDF_PROBE_INTERVAL_MS` للمسبار و`PDF_EVIDENCE_INTERVAL_MS` لغيره
 */
export function laneIntervalMs(category: PdfEvidenceLaneCategory): number {
  return category === "probe" ? PDF_PROBE_INTERVAL_MS : PDF_EVIDENCE_INTERVAL_MS;
}

/**
 * هل صفحة المسح حرّكت حاجة. مش كل عدد تقدّم: الشذوذ ولا لسه موجود ولا فشل المخزن أخبار
 * سيئة بس الصفحة نفسها ما اتحرّكتش، والمهام اللي اتزوّرت لوحدها مش إنجاز.
 *
 * @param report تقرير الصفحة
 * @returns `true` لو انتهى أثر أو اتحذف أو اتعاد فحصه أو اتحرّك موعد مهمة
 */
export function hasSweepProgress(report: PdfSweepReport): boolean {
  return (
    report.expired > 0 ||
    report.deleted > 0 ||
    report.rechecked > 0 ||
    report.markersCleared > 0 ||
    report.markersMoved > 0
  );
}

/**
 * هل صفحة الفحص المستقل حرّكت حاجة، بنفس معنى `hasSweepProgress` ومعاها المواعيد المصلحة.
 *
 * @param report تقرير الصفحة
 * @returns `true` لو اتحذف شيء أو اتعاد فحصه أو اتحرّك أو اتصلح موعد مهمة
 */
export function hasScanProgress(report: PdfScanReport): boolean {
  return (
    report.deleted > 0 ||
    report.rechecked > 0 ||
    report.markersCleared > 0 ||
    report.markersMoved > 0 ||
    report.markersRestored > 0
  );
}

/**
 * بيغلق دورة مسار ويحدّد ميعاد اللي بعدها، وبيصفّر عدّادها. الدورة اللي فشلت زياراتها كلها
 * بتتراجع تراجع متزايد بيكمّل من الدورة اللي قبلها: عدّاده هنا مش عدّاد الحلقة، فتنازل
 * الحلقة عن الدور بين لفّتين ما بيمسحهوش. غير كده التراجع بيتصفّر، والميعاد من بداية الدورة
 * ومش في الماضي، فالدورة اللي طالت مش بتجمّع مواعيد فاتت. الدورة اللي لسه وراها شغل
 * (`behind`) بتبدأ اللي بعدها على طول.
 *
 * @param lane المسار في آخر دورته
 * @param nowMs الآن بالمللي ثانية على ساعة `monotonicNow`
 */
export function concludeEvidenceLaneCycle(lane: PdfEvidenceLane, nowMs: number): void {
  if (lane.failed > 0 && lane.succeeded === 0) {
    // Every visit failed, so the database is the suspect: one backoff grows from cycle to cycle.
    lane.failures += 1;
    lane.dueAt = nowMs + pdfBackoffMs(lane.failures);
  } else {
    lane.failures = 0;
    lane.dueAt = lane.behind
      ? nowMs
      : Math.max(nowMs, lane.cycleStartedAt + laneIntervalMs(lane.category));
  }
  lane.succeeded = 0;
  lane.failed = 0;
  lane.behind = false;
}

/**
 * قراءة صفحة العيادات فشلت: المؤشّر بيفضل مكانه (النداء الجاي بيقرا نفس الصفحة)، والمسار
 * بس هو اللي بيستنى تراجع متزايد، فباقي المسارات المستحقة ما بتتأخرش عنه.
 *
 * @param lane المسار اللي قراءته فشلت
 * @param nowMs الآن بالمللي ثانية على ساعة `monotonicNow`
 */
export function failEvidenceLaneFinder(lane: PdfEvidenceLane, nowMs: number): void {
  lane.failures += 1;
  lane.dueAt = nowMs + pdfBackoffMs(lane.failures);
}
