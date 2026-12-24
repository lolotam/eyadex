import { pdfClinicEligible, type PdfClinicEligibility } from "./pdf-clinic-eligibility.ts";
import { pdfRenderRevisionMatches, pdfRendererPrefix } from "./pdf-render-revision.ts";

/** أسباب رفض النشر الثلاثة؛ ترتيبهم هو الترتيب اللي القرار بيتحسب بيه. */
export type PdfPublishRefusal = "ineligible" | "renderer_mismatch" | "stale";

/** قرار النشر: ينشر، أو يرفض بسبب واحد ومن غير أي كتابة. */
export type PdfPublishDecision = "publish" | PdfPublishRefusal;

/**
 * حقائق العيادة المقروءة تحت قفلها: الحالة، الاشتراك الساري، وحدة المالية، ومراجعة العرض.
 * الأهلية (`pdfClinicEligible`) هي نفسها اللي بيتقرر بيها قبل قراءة أي بيانات قابلة للطباعة.
 */
export interface PdfPublishClinicFacts extends PdfClinicEligibility {
  readonly revision: string;
}

/** ما الفاتورة المقفولة بتربطه: المراجع والفرع اللي اترسمت عليهم وإصدارها. */
export interface PdfPublishInvoiceFacts {
  readonly patientId: string;
  readonly branchId: string;
  readonly version: number;
}

/** الحقائق اللي قرار النشر بيتحسب منها؛ الـ SQL بيجمعها بس ومش بيقارن حاجة. */
export interface PdfPublishFacts {
  readonly clinic: PdfPublishClinicFacts;
  /** `null` لو صف المراجع مش موجود. */
  readonly patient: { readonly revision: string } | null;
  /** `null` لو صف الفرع مش موجود. */
  readonly branch: { readonly revision: string } | null;
  /** `null` لو صف الفاتورة مش موجود. */
  readonly invoice: PdfPublishInvoiceFacts | null;
  /** هوية المهمة زي ما التأجير حملها. */
  readonly job: { readonly invoiceVersion: number; readonly renderRevision: string };
  /** المراجع والفرع زي ما الرسم اتعمل عليهم، من اللقطة. */
  readonly rendered: { readonly patientId: string; readonly branchId: string };
  /** بادئة الـ renderer الموثوقة من تركيب الـ deployment. */
  readonly rendererRevision: string;
}

/**
 * يقرر نشر أثر PDF من حقائق مقروءة، من غير أي وصول لقاعدة البيانات.
 *
 * الترتيب مقصود: العيادة غير المؤهلة — موقوفة، اشتراكها خلص، أو المالية مقفولة — بتسبق أي حاجة
 * لأن ده قرار مستقل عن مدخلات المهمة. بعده بادئة الـ renderer: هوية رسم بادئتها مش بتاعة الـ
 * deployment ده (أو مش قانونية أصلاً) مش بتتنشر هنا، ومش بترمي جوه القرار. آخر حاجة القِدم: صف
 * ناقص، أو فاتورة مش بتربط نفس المراجع والفرع اللي اترسم عليهم، أو إصدارها اتغيّر، أو أي مراجعة
 * عرض من التلاتة اختلفت عن هوية الرسم.
 *
 * @param facts حقائق المصادر والمهمة كما قُرئت
 * @returns `publish` أو سبب الرفض
 */
export function pdfPublishDecision(facts: PdfPublishFacts): PdfPublishDecision {
  const { clinic } = facts;
  if (!pdfClinicEligible(clinic)) return "ineligible";
  if (!fromTrustedRenderer(facts.job.renderRevision, facts.rendererRevision)) {
    return "renderer_mismatch";
  }
  const { patient, branch, invoice } = facts;
  if (patient === null || branch === null || invoice === null) return "stale";
  if (
    invoice.patientId !== facts.rendered.patientId ||
    invoice.branchId !== facts.rendered.branchId ||
    invoice.version !== facts.job.invoiceVersion
  ) {
    return "stale";
  }
  const current = pdfRenderRevisionMatches(facts.job.renderRevision, {
    clinic: clinic.revision,
    branch: branch.revision,
    patient: patient.revision,
  });
  return current ? "publish" : "stale";
}

/** هوية رسم قانونية بادئتها هي الموثوقة؛ أي حاجة تانية (بما فيها اللي مش قانونية) مش من هنا. */
function fromTrustedRenderer(renderRevision: string, rendererRevision: string): boolean {
  try {
    return pdfRendererPrefix(renderRevision) === rendererRevision;
  } catch {
    return false;
  }
}
