import type { PreparePdfLogo } from "@eyadex/invoice-pdf/runtime";

import type { PdfJobAttempt } from "./execute-pdf-job-attempt.ts";
import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { isPdfLogoBytes, isPdfLogoKey } from "./domain/pdf-logo.ts";
import type { PdfLogoSource } from "./ports/pdf-logo-source.ts";
import { pdfLogoFile } from "./rendering/pdf-logo-file.ts";

/**
 * يحضّر الشعار كسولًا داخل نداء المصيّر بعد حجزه: مفتاح `null` معناه مستند من غير شعار ومن غير
 * أي لمس للمخزن؛ والمفتاح لازم يخص العيادة المؤجَّرة قبل أي طلب.
 *
 * المهلة هي الأصغر من سقف الجلب والشغل المتبقي في لحظة النداء، فجلب بطيء يفشل المحاولة كمخزن
 * تعطّل من غير ما يوقف المصيّر؛ ولو المحاولة وقفت أو ما بقاش وقت، النداء بيرفض من غير جلب،
 * عشان ما يتجيبش نتيجة هتترمى. ولو المحاولة وقفت والجلب في الطيران، الحيوية بتتفحص تاني بعد ما
 * الجلب يرجع، فمحاولة واقفة ما بيتكتبلها ملف شعار. مفيش بديل لمستند من غير شعار: شعار مُهيَّأ ما
 * اتقراش فشل.
 *
 * @param attempt المحاولة (إشارتها وميزانيتها)
 * @param logos مصدر الشعار للقراءة فقط
 * @param clinicId العيادة المؤجَّرة
 * @param logoKey مفتاح الشعار من اللقطة، أو `null`
 * @param now الساعة الرتيبة
 * @param logoGetMaxMs سقف الجلب المُحقّق
 * @returns محضّر الشعار اللي بيتعدّي للمصيّر
 */
export function preparePdfLogoFor(
  attempt: PdfJobAttempt,
  logos: PdfLogoSource,
  clinicId: string,
  logoKey: string | null,
  now: () => number,
  logoGetMaxMs: number,
): PreparePdfLogo {
  return async () => {
    attempt.checkLive();
    if (logoKey === null) return null;
    if (!isPdfLogoKey(clinicId, logoKey)) throw new PdfCauseError("pdf_invalid_model");
    const timeoutMs = Math.min(logoGetMaxMs, attempt.budget.workMs(now()));
    if (timeoutMs <= 0) throw new PdfCauseError("pdf_lease_aborted");
    const bytes = await logos.get(clinicId, logoKey, attempt.signal, timeoutMs);
    // The source may answer after a stop that arrived mid-fetch: a stopped attempt writes no file.
    attempt.checkLive();
    if (!isPdfLogoBytes(bytes)) throw new PdfCauseError("pdf_invalid_model");
    return pdfLogoFile(bytes);
  };
}
