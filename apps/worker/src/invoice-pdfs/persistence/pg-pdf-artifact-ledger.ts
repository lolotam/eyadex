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
import {
  allocatePdfUpload,
  markPdfUnknown,
  markPdfUnsent,
  markPdfUploaded,
} from "./pg-pdf-upload.ts";
import { publishPdfArtifact } from "./pg-pdf-publish.ts";

/** دفتر محاولات رفع الـ PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي. */
export class PgPdfArtifactLedger implements PdfArtifactLedger {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGenerator,
  ) {}

  allocateUpload(fence: PdfJobFence): Promise<PdfUploadAllocationAnswer> {
    return allocatePdfUpload(this.db, this.ids, fence);
  }

  markUploaded(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return markPdfUploaded(this.db, fence, uploadId);
  }

  markUnsent(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return markPdfUnsent(this.db, fence, uploadId);
  }

  markUnknown(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return markPdfUnknown(this.db, fence, uploadId);
  }

  publish(
    job: PdfPublishJob,
    uploadId: string,
    publication: PdfPublication,
    sources: PdfPublishSources,
  ): Promise<PdfPublishAnswer> {
    return publishPdfArtifact(this.db, this.ids, { job, uploadId, publication, sources });
  }
}
