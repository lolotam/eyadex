import type { Database, IdGenerator } from "@eyadex/db";

import type { PdfFenceAnswer, PdfJobFence } from "../ports/pdf-job-store.ts";
import type {
  PdfArtifactLedger,
  PdfPublication,
  PdfPublishAnswer,
  PdfPublishJob,
  PdfPublishSources,
  PdfUploadAllocationAnswer,
  PdfUploadFence,
} from "../ports/pdf-artifact-ledger.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";
import {
  allocatePdfUpload,
  markPdfUnknown,
  markPdfUnsent,
  markPdfUploaded,
} from "./pg-pdf-upload.ts";
import { publishPdfArtifact } from "./pg-pdf-publish.ts";

/**
 * دفتر محاولات رفع الـ PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة بتخرج عبر `withPdfDbFailure`، فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`.
 */
export class PgPdfArtifactLedger implements PdfArtifactLedger {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGenerator,
  ) {}

  allocateUpload(fence: PdfJobFence): Promise<PdfUploadAllocationAnswer> {
    return withPdfDbFailure(() => allocatePdfUpload(this.db, this.ids, fence));
  }

  markUploaded(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => markPdfUploaded(this.db, fence, uploadId));
  }

  markUnsent(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => markPdfUnsent(this.db, fence, uploadId));
  }

  markUnknown(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return withPdfDbFailure(() => markPdfUnknown(this.db, fence, uploadId));
  }

  publish(
    job: PdfPublishJob,
    uploadId: string,
    publication: PdfPublication,
    sources: PdfPublishSources,
  ): Promise<PdfPublishAnswer> {
    return withPdfDbFailure(() =>
      publishPdfArtifact(this.db, this.ids, { job, uploadId, publication, sources }),
    );
  }
}
