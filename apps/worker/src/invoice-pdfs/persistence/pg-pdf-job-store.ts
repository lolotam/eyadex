import type { Database, IdGenerator } from "@eyadex/db";

import type { PdfFailureCode } from "../domain/pdf-job-failure.ts";
import { pdfTrustedRendererRevision } from "../domain/pdf-render-revision.ts";
import type { PdfClaim, PdfFenceAnswer, PdfJobFence, PdfJobStore } from "../ports/pdf-job-store.ts";
import { claimPdfJob } from "./pg-pdf-claim.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";
import { failPdfJob, heartbeatPdfJob } from "./pg-pdf-fence.ts";
import { supersedePdfJob } from "./pg-pdf-supersede.ts";

/**
 * مخزن مهام PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة بتخرج عبر `withPdfDbFailure`، فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`.
 */
export class PgPdfJobStore implements PdfJobStore {
  private readonly rendererRevision: string;

  /**
   * @param db قاعدة البيانات
   * @param ids مولّد المعرّفات
   * @param rendererRevision بادئة الـ renderer الموثوقة للعامل ده؛ الالتقاط والاستعادة ما بيلمسوش
   *   غير مهام بادئتها
   * @throws TypeError لو البادئة مش بالشكل المسموح
   */
  constructor(
    private readonly db: Database,
    private readonly ids: IdGenerator,
    rendererRevision: string,
  ) {
    this.rendererRevision = pdfTrustedRendererRevision(rendererRevision);
  }

  claimNext(clinicId: string): Promise<PdfClaim> {
    return withPdfDbFailure(() => claimPdfJob(this.db, this.ids, clinicId, this.rendererRevision));
  }

  heartbeat(fence: PdfJobFence): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => heartbeatPdfJob(this.db, fence));
  }

  recordFailure(fence: PdfJobFence, code: PdfFailureCode): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => failPdfJob(this.db, fence, code));
  }

  supersede(fence: PdfJobFence): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => supersedePdfJob(this.db, fence));
  }
}
