import { PdfCleanupError, PdfProcessError } from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "../domain/pdf-artifact.ts";

/**
 * يترجم فشل وصل من مصيّر PDF أو من باني النموذج إلى سبب ثابت، ويعيد رمي ما لا يعرفه كما هو.
 *
 * الخطأ المصنّف يحمل رمز السبب وحده كرسالة، والأصل محفوظ كـ `cause`؛ بايتات المستند ونص
 * المراجع ومسارات التشغيل ونص الاستثناء الأصلي لا تدخل الخطأ المصنّف أبدًا. `PdfCleanupError`
 * يُفحص قبل `PdfProcessError` لأنه يرث منه ويحمل رمز `pdf_render_failed`، والتمييز بينهما هو
 * ما يخبر P4b-3 أن يعيد إنشاء النسخة بدل أن يعيد المحاولة على نفس النسخة المسمومة.
 *
 * @param error الخطأ كما وصل من المصيّر أو من باني النموذج
 * @returns لا يرجع أبدًا: يرمي `PdfCauseError` مصنّفًا، أو يعيد رمي الخطأ الأصلي بلا تغيير
 */
export function pdfRenderFailure(error: unknown): never {
  if (error instanceof PdfCleanupError) {
    throw new PdfCauseError("pdf_renderer_unavailable", { cause: error });
  }
  if (error instanceof PdfProcessError) {
    throw new PdfCauseError(error.code, { cause: error });
  }
  // باني النموذج يرمي `Error` عادي برمز ثابت في رسالته، فالإشارة الوحيدة هي الرسالة نفسها.
  if (error instanceof Error && error.message === "pdf_model_invalid") {
    throw new PdfCauseError("pdf_invalid_model", { cause: error });
  }
  throw error;
}
