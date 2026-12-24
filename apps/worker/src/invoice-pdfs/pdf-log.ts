import type { Logger } from "@eyadex/observability";

import { INVOICE_PDF_LOG_EVENTS } from "../shared/log-events.ts";
import {
  PDF_FAILURE_LOG_CODES,
  pdfFailureFromError,
  type PdfFailureLogCode,
  type PdfFailureMapping,
} from "./domain/pdf-artifact.ts";
import { PDF_FAILURE_CODES, type PdfFailureCode } from "./domain/pdf-job-failure.ts";
import type { PdfJobResult } from "./execute-pdf-job.ts";
import {
  PDF_LOG_COUNT_MAX,
  PDF_SCAN_CATEGORIES,
  PDF_SWEEP_CATEGORIES,
  type PdfScanCategory,
  type PdfSweepCategory,
} from "./pdf-schedule-policy.ts";

/** رسالة واحدة من رسائل المسار الثابتة؛ أي نص تاني بيرمي قبل ما أي حاجة تتسجَّل. */
export type PdfLogEvent = (typeof INVOICE_PDF_LOG_EVENTS)[number];

/** صفحة الشغل اللي بتتسجَّل: مرحلة مسح، أو قائمة فحص، أو مرّة مسبار. */
export type PdfLogCategory = PdfSweepCategory | PdfScanCategory | "probe";

/** قيم `outcome` المسموح تسجيلها: نتائج المحاولة زي ما بتطلع من منفّذها. */
type PdfLogOutcome = PdfJobResult["outcome"];

/**
 * الحقول اللي ممكن تروح مع رسالة من رسائل المسار: أعداد، وقيم منطقية، ورموز من قوائم مغلقة،
 * وكل واحد اختياري. مفيش فيها مكان لمعرّف ولا مفتاح ولا نص خطأ، والقيمة اللي شكلها غلط
 * بتتشال وقت التشغيل. أعداد تقارير المسح والفحص والمسبار بنفس أسمائها هنا، فالتقرير بيعدي
 * من غير إعادة تسمية.
 */
export interface PdfLogFields {
  /** صفوف القوائم اللي الفحص المستقل قراها (`PdfScanReport`). */
  readonly found?: number;
  /** أثر انتهت صلاحيته في المسح. */
  readonly expired?: number;
  /** الأعداد التمانية المشتركة بين تقرير المسح وتقرير الفحص، بنفس معناها في الاتنين. */
  readonly jobsVisited?: number;
  readonly anomalies?: number;
  readonly deleted?: number;
  readonly stillPresent?: number;
  readonly storeFailed?: number;
  readonly rechecked?: number;
  readonly markersCleared?: number;
  readonly markersMoved?: number;
  /** موعد مهمة اتصلح في الفحص المستقل بس. */
  readonly markersRestored?: number;
  /** أعداد مرّة المسبار: العيادات المزورة والفاشلة، وصفوف الدليل غير المثبتة وأقدم عمر لها. */
  readonly clinicsVisited?: number;
  readonly clinicsFailed?: number;
  readonly unproven?: number;
  readonly oldestUnprovenAgeSeconds?: number;
  readonly readyJobWithoutArtifact?: number;
  readonly inconsistentUploads?: number;
  /** مدة الشغل، وعدد الصفوف المُدرَجة، ونداءات المخزن الناجحة والفاشلة. */
  readonly durationMs?: number;
  readonly listed?: number;
  readonly callsSucceeded?: number;
  readonly callsFailed?: number;
  /** هل فيه صفحة بعدها، والصفحة وقفت على ميزانيتها، والكتابة النهائية اتطبّقت. */
  readonly more?: boolean;
  readonly timedOut?: boolean;
  readonly recorded?: boolean;
  /** ملف مؤقّت فضل بعد المحاولة، ورفع مش مؤكّد فضل ورا المحاولة. */
  readonly spoolLeftBehind?: boolean;
  readonly uploadLeftUnresolved?: boolean;
  /** إن عدد اتقصّ عند السقف (`true` جاية بتفرضه)؛ بيتحسب في كل سطر. */
  readonly capped?: boolean;
  /** نتيجة المهمة، وصفحة الشغل، ورمز الفشل العام ورمز السجل (أو `null`). */
  readonly outcome?: PdfLogOutcome;
  readonly category?: PdfLogCategory;
  readonly code?: PdfFailureCode;
  readonly logCode?: PdfFailureLogCode | null;
}

/** الحقول الفاضية: النداء من غير حقول بيكتب `capped` بس. */
const EMPTY: PdfLogFields = {};

/** قيم `outcome` الوحيدة المقبولة وقت التشغيل. */
const PDF_LOG_OUTCOMES: readonly PdfLogOutcome[] = [
  "published",
  "superseded",
  "cancelled",
  "lease_lost",
  "untouched",
  "failed",
];

/** مفاتيح الأعداد: كل واحد بيتقرا باسمه ويتكتب باسمه؛ أي مفتاح تاني ما بيتقرا أصلًا. */
const COUNT_KEYS = [
  "found",
  "expired",
  "jobsVisited",
  "anomalies",
  "deleted",
  "stillPresent",
  "storeFailed",
  "rechecked",
  "markersCleared",
  "markersMoved",
  "markersRestored",
  "clinicsVisited",
  "clinicsFailed",
  "unproven",
  "oldestUnprovenAgeSeconds",
  "readyJobWithoutArtifact",
  "inconsistentUploads",
  "durationMs",
  "listed",
  "callsSucceeded",
  "callsFailed",
] as const satisfies readonly (keyof PdfLogFields)[];

/** مفاتيح القيم المنطقية، غير `capped` اللي بيتحسب في كل سطر. */
const BOOLEAN_KEYS = [
  "more",
  "timedOut",
  "recorded",
  "spoolLeftBehind",
  "uploadLeftUnresolved",
] as const satisfies readonly (keyof PdfLogFields)[];

type PdfLogValue = boolean | number | string;
type PdfLogLevel = "info" | "warn" | "error";

/** بيقبل النص لو هو بالظبط واحد من القائمة المغلقة، مش أي شكل شبهه. */
function allowed(list: readonly string[], value: unknown): value is string {
  return typeof value === "string" && list.includes(value);
}

/**
 * بيحدّد مستوى الرسالة من اسمها الثابت، وبرفض أي اسم برّه القائمة قبل ما يتكتب أي سطر:
 * `completed` خبر عادي، و`evidence alert` تنبيه، وكل الباقي خطأ.
 *
 * @throws TypeError برمز `invalid_pdf_log_event` لو الرسالة مش من القائمة
 */
function levelOf(event: PdfLogEvent): PdfLogLevel {
  if (!(INVOICE_PDF_LOG_EVENTS as readonly string[]).includes(event)) {
    // The unknown text is a programming fault and is itself never written, not even as an error.
    throw new TypeError("invalid_pdf_log_event");
  }
  if (event === "invoice pdf evidence alert") return "warn";
  return event.endsWith(" completed") ? "info" : "error";
}

/**
 * بيبني اللي بيتسجَّل: كل مفتاح بيتقرا باسمه من القوائم الثابتة وقيمته بتتفحص لوحدها، فمفتاح
 * غريب ما بيتقرا أصلًا مهما كان جوه الحقول. من الأعداد ما بيعديش غير الصحيح غير السالب،
 * واللي فوق السقف بيتقصّ ويرفع `capped`، وكل قيمة تانية شكلها غلط بتتشال.
 */
function project(fields: PdfLogFields): {
  values: Record<string, PdfLogValue>;
  capped: boolean;
} {
  const values: Record<string, PdfLogValue> = {};
  let capped = fields.capped === true;
  for (const key of COUNT_KEYS) {
    const count = fields[key];
    // Negative, fractional or non-finite numbers are not counts: they are left out.
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) continue;
    if (count > PDF_LOG_COUNT_MAX) {
      values[key] = PDF_LOG_COUNT_MAX;
      capped = true;
    } else {
      values[key] = count;
    }
  }
  for (const key of BOOLEAN_KEYS) {
    const flag = fields[key];
    if (typeof flag === "boolean") values[key] = flag;
  }
  const { outcome, category, code, logCode } = fields;
  if (allowed(PDF_LOG_OUTCOMES, outcome)) values["outcome"] = outcome;
  const known =
    category === "probe" ||
    allowed(PDF_SWEEP_CATEGORIES, category) ||
    allowed(PDF_SCAN_CATEGORIES, category);
  if (known) values["category"] = category;
  if (allowed(PDF_FAILURE_CODES, code)) values["code"] = code;
  if (allowed(PDF_FAILURE_LOG_CODES, logCode)) values["logCode"] = logCode;
  return { values, capped };
}

/** بيكتب السطر الواحد تحت `invoicePdf`، وأي رمي من المسجّل نفسه بيتبلع. */
function emit(
  logger: Logger,
  level: PdfLogLevel,
  event: PdfLogEvent,
  fields: PdfLogFields,
  failure?: PdfFailureMapping,
): void {
  const { values, capped } = project(fields);
  if (failure !== undefined) {
    values["code"] = failure.code;
    if (failure.logCode !== null) {
      values["logCode"] = failure.logCode;
    } else {
      // The classification owns the pair: a caller's logCode never outlives the code it came with.
      delete values["logCode"];
    }
  }
  values["capped"] = capped;
  try {
    logger[level]({ invoicePdf: values }, event);
  } catch {
    // A throwing sink must never disrupt scheduling or retirement.
  }
}

/**
 * بيسجّل رسالة من رسائل مسار فواتير PDF (ADR-0043 §5) والحقول المسموح بها تحت `invoicePdf` بس.
 * الرسالة اسم ثابت والبيانات أعداد ورموز، فمفيش بيانات عيادة بتوصل للسطر.
 *
 * @param logger المسجّل
 * @param event اسم الرسالة من `INVOICE_PDF_LOG_EVENTS`
 * @param fields الحقول؛ كل واحد اختياري
 * @throws TypeError برمز `invalid_pdf_log_event` لو الرسالة مش من القائمة، ومن غير أي سطر
 */
export function pdfLog(logger: Logger, event: PdfLogEvent, fields: PdfLogFields = EMPTY): void {
  emit(logger, levelOf(event), event, fields);
}

/**
 * زي `pdfLog` وبعده رمز الفشل العام ورمز السجل اللي `pdfFailureFromError` صنّف بيهم الخطأ.
 * الخطأ الأصلي وسببه ما بيتقرا أصلًا: مفيش نص خطأ ولا `cause` ولا `original` بيوصّل السجل.
 *
 * @param logger المسجّل
 * @param event اسم الرسالة من `INVOICE_PDF_LOG_EVENTS`
 * @param error الخطأ كما وصل
 * @param fields حقول إضافية؛ كل واحد اختياري
 * @throws TypeError برمز `invalid_pdf_log_event` لو الرسالة مش من القائمة، ومن غير أي سطر
 */
export function pdfLogFailure(
  logger: Logger,
  event: PdfLogEvent,
  error: unknown,
  fields: PdfLogFields = EMPTY,
): void {
  const level = levelOf(event);
  // Only the fixed code pair is taken; the mapper's `original` stays behind.
  const { code, logCode } = pdfFailureFromError(error);
  emit(logger, level, event, fields, { code, logCode });
}
