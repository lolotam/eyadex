import type { Database, IdGenerator } from "@eyadex/db";

import type { PdfFenceAnswer } from "../ports/pdf-job-store.ts";
import type {
  PdfArtifactLedger,
  PdfPublication,
  PdfUploadAllocationAnswer,
  PdfUploadFence,
} from "../ports/pdf-artifact-ledger.ts";
import { allocatePdfUpload, markPdfUnknown, markPdfUploaded } from "./pg-pdf-upload.ts";
import { publishPdfArtifact } from "./pg-pdf-publish.ts";

/** دفتر محاولات رفع الـ PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي. */
export class PgPdfArtifactLedger implements PdfArtifactLedger {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGenerator,
  ) {}

  allocateUpload(fence: PdfUploadFence): Promise<PdfUploadAllocationAnswer> {
    return allocatePdfUpload(this.db, this.ids, fence);
  }

  markUploaded(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return markPdfUploaded(this.db, fence, uploadId);
  }

  markUnknown(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer> {
    return markPdfUnknown(this.db, fence, uploadId);
  }

  publish(
    fence: PdfUploadFence,
    uploadId: string,
    publication: PdfPublication,
  ): Promise<PdfFenceAnswer> {
    return publishPdfArtifact(this.db, this.ids, { fence, uploadId, publication });
  }
}
