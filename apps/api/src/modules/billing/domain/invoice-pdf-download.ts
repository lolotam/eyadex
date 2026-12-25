import type {
  PdfBundle,
  PdfCandidate,
  PdfGeneration,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";
import { invoicePdfStatus } from "./invoice-pdf-state.ts";

/**
 * حد زمني واحد لقراءة الكائن المشفّر والتحقق منه بالمللي ثانية (ADR-0044 §5): بيبدأ قبل قراءة C1
 * مباشرة ومابيتجددش، واللي عداه بيتلغي ومابيتسلمش.
 */
export const DOWNLOAD_OBJECT_BUDGET_MS = 5_000;

/** نتيجة القرار الأول: الاحتفاظ بالمرشّح بالظبط، أو رفض بكود واحد من غير أي قراءة من المخزن. */
export type DownloadFirstPass =
  | { readonly kind: "ready"; readonly candidate: PdfCandidate }
  | {
      readonly kind: "refuse";
      readonly code: "pdf_pending" | "pdf_request_required" | "pdf_render_failed";
    };

/** اللي القرار الأول بيربطه بالجيل: مالك الفاتورة ورقمها وحالتها. */
export type PdfOwnerFacts = Pick<PdfCandidate, "patientId" | "branchId" | "number" | "status">;

/** القيم المقروءة أو المقفولة اللي المرشّح الأصلي بيتقارن بيها، حقل حقل. */
export interface LockedPdfCandidate extends PdfOwnerFacts {
  readonly version: number;
  readonly revision: string;
  readonly bundle: PdfBundle | null;
}

/** حقول `PdfBundle` التسعة، بالترتيب؛ كل واحد لازم يتطابق بالظبط مع المرشّح. */
const BUNDLE_FIELDS: readonly (keyof PdfBundle)[] = [
  "jobId",
  "attempt",
  "fence",
  "uploadId",
  "artifactId",
  "storageKey",
  "cipherKeyVersion",
  "byteLength",
  "expiresAt",
];

/**
 * بيرشّد القرار الأول من حقول السجل (ADR-0044 §4، أول شرط يطبق): شغل حي مستني = `pdf_pending`، وشغل
 * `ready` حي بدليل كامل وحزمة من نفس الشغل = مرشّح بيتحتفظ بيه زي ما هو، وغير كده رفض. مفيش نتيجة
 * بترجع `pending` لشغل تاني ولا بتسأل المخزن.
 *
 * @param facts حقول الجيل زي ما القارئ رجّعها
 * @param bundle حزمة الشغل المختار، أو `null`
 * @param meta الجيل ومالك الفاتورة ورقمها وحالتها
 * @returns المرشّح، أو كود الرفض
 */
export function classifyDownloadFirstPass(
  facts: PdfStateFacts,
  bundle: PdfBundle | null,
  meta: PdfGeneration & PdfOwnerFacts,
): DownloadFirstPass {
  const outcome = invoicePdfStatus(facts);
  // The status word becomes the route's own code: a terminal `failed` and any malformed evidence are the
  // server's fault, and a cancelled or expired job asks for a new request like a missing one.
  if (outcome.status === "ready") {
    return bundle !== null && facts.live?.jobId === bundle.jobId
      ? { kind: "ready", candidate: { ...meta, ...bundle } }
      : { kind: "refuse", code: "pdf_render_failed" };
  }
  if (outcome.status === "pending") return { kind: "refuse", code: "pdf_pending" };
  if (outcome.status === "request_required" || outcome.status === "cancelled") {
    return { kind: "refuse", code: "pdf_request_required" };
  }
  return { kind: "refuse", code: "pdf_render_failed" };
}

/**
 * بيقارن المرشّح بالقيم اللي اتقرأت أو اتقفلت بعده: الإصدار والحالة والمراجعة والمالك والرقم وحقول
 * الحزمة التسعة كلهم، بالظبط. أي فرق = مش مطابقة؛ مافيش تبديل لشغل بديل ولو كان صالح.
 *
 * @param candidate المرشّح الأصلي
 * @param locked القيم الجديدة
 * @returns صح لو كل حقل اتطابق
 */
export function matchesCandidate(candidate: PdfCandidate, locked: LockedPdfCandidate): boolean {
  const bundle = locked.bundle;
  if (bundle === null) return false;
  return (
    candidate.version === locked.version &&
    candidate.status === locked.status &&
    candidate.revision === locked.revision &&
    candidate.patientId === locked.patientId &&
    candidate.branchId === locked.branchId &&
    candidate.number === locked.number &&
    BUNDLE_FIELDS.every((field) => candidate[field] === bundle[field])
  );
}

/** حكم قراءة تانية لنفس الجيل ضد المرشّح: مطابقة، أو «اطلب نسخة» (409)، أو فشل الرسم (503). */
export type PdfBundleVerdict = "match" | "pdf_request_required" | "pdf_render_failed";

// A state that no longer proves the bundle: the same live ready job with broken evidence is unexplained
// and answers 503; anything else, pending again, terminal or another live job, means the original bundle
// is gone or replaced and answers 409 (ADR-0044 §6, decision 9).
const displaced = (candidate: PdfCandidate, facts: PdfStateFacts): PdfBundleVerdict => {
  const live = facts.live;
  return live?.jobId === candidate.jobId && live.status === "ready"
    ? "pdf_render_failed"
    : "pdf_request_required";
};

/**
 * بيحكم على قراءة تانية للجيل الأصلي (ADR-0044 §6، الخطوة 4): الحالة بتترشّد تاني هنا وماتتاخدش من
 * القارئ على محمل الجل، والحزمة لازم تكون هي هي بالظبط. حزمة شغل تاني، حتى لو صالح، أو مفيش حزمة
 * ولا شغل مش مثبت جاهزيته = `pdf_request_required`؛ ونفس الشغل بحزمة أو حقول مختلفة =
 * `pdf_render_failed`.
 *
 * @param candidate المرشّح الأصلي
 * @param locked المالك والإصدار والحالة والمراجعة والرقم والحزمة زي ما اتقراو دلوقتي
 * @param facts حقول الجيل في القراءة دي
 * @param bundle حزمة الشغل المختار في القراءة دي، أو `null`
 * @returns المطابقة، أو كود الجواب
 */
export function judgePdfBundle(
  candidate: PdfCandidate,
  locked: LockedPdfCandidate,
  facts: PdfStateFacts,
  bundle: PdfBundle | null,
): PdfBundleVerdict {
  // Classified here, not trusted from the reader: a bundle that is not what the state domain itself
  // calls the live ready job proves nothing, whatever else it says.
  if (
    bundle === null ||
    invoicePdfStatus(facts).status !== "ready" ||
    facts.live?.jobId !== bundle.jobId
  ) {
    return displaced(candidate, facts);
  }
  if (bundle.jobId !== candidate.jobId) return "pdf_request_required";
  return matchesCandidate(candidate, locked) ? "match" : "pdf_render_failed";
}

/** قراءة تانية للفاتورة وجيلها وحالتها: القرار الأول وإعادة القراءة بعد فشل الكائن بيرجعوها. */
export interface PdfSecondLook {
  readonly target: PdfOwnerFacts & Readonly<{ version: number }>;
  readonly generation: PdfGeneration;
  readonly facts: PdfStateFacts;
  readonly bundle: PdfBundle | null;
}

/** جواب إعادة القراءة بعد فشل الكائن: مش موجود (404)، أو تعارض الإصدار (412)، أو «اطلب نسخة» (409)، أو فشل الرسم (503). */
export type FailureRereadVerdict =
  "not_found" | "version_conflict" | "pdf_request_required" | "pdf_render_failed";

/**
 * بيقرر جواب إعادة القراءة المتصلة بعد فشل الكائن (ADR-0044 §2 و§6): فاتورة بقت لمالك تاني الأول
 * (`not_found` زي المعاملة المقفولة بالظبط)، وبعده تعارض الإصدار أو الحالة، وبعده المراجعة أو الحزمة
 * اللي راحت أو اتاستبدلت، وغير كده فشل الرسم. مافيش جواب بيوصف حالة الشغل الجديد (`pdf_pending`
 * ولا `failed`) لمرشّح اتعمل له fetch خلاص.
 *
 * @param candidate المرشّح الأصلي
 * @param look ما اتقرا تاني: الفاتورة وجيلها وحقول حالته وحزمة الشغل
 * @returns كود الجواب
 */
export function classifyFailureReread(
  candidate: PdfCandidate,
  look: PdfSecondLook,
): FailureRereadVerdict {
  const { target, generation, facts, bundle } = look;
  // The same answer the locked pass gives (§2): the original's owner is part of what was compared.
  if (target.patientId !== candidate.patientId || target.branchId !== candidate.branchId) {
    return "not_found";
  }
  if (target.version !== candidate.version || target.status !== candidate.status) {
    return "version_conflict";
  }
  if (generation.revision !== candidate.revision) return "pdf_request_required";
  // The object already failed: an unchanged bundle is the plain 503, and anything else names what moved.
  const verdict = judgePdfBundle(
    candidate,
    {
      version: target.version,
      status: target.status,
      revision: generation.revision,
      patientId: target.patientId,
      branchId: target.branchId,
      number: target.number,
      bundle,
    },
    facts,
    bundle,
  );
  return verdict === "match" ? "pdf_render_failed" : verdict;
}
