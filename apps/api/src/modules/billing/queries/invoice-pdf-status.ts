import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import type { Database } from "@eyadex/db";

import { ApiError, ServiceUnavailableError } from "../../../shared/errors.ts";
import type { Clock } from "../../tenancy/index.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import { invoicePdfStatus } from "../domain/invoice-pdf-state.ts";
import { pdfRevision } from "../domain/pdf-revision.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { InvoicePdfStateReader } from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { PDF_UNAVAILABLE } from "../rendering/pdf-unavailable.ts";
import { InvoicePdfAccess } from "../use-cases/invoice-pdf-access.ts";

/** قراءة حالة توليد PDF الفاتورة الحالية: نصيحة للعميل، مش دليل إن الملف يتسلم. */
export interface InvoicePdfStatusReader {
  /**
   * بيرد بحالة الجيل الحالي للفاتورة، بعد التفويض الكامل ومن غير أي كتابة أو قفل.
   *
   * @param actor الفاعل
   * @param invoiceId الفاتورة
   * @returns الحالة
   * @throws `ApiError` بأول سبب رفض، أو `pdf_render_failed` لجاهزية غير متسقة
   */
  status(actor: BillingActor, invoiceId: string): Promise<InvoicePdfStatus>;
}

/** الحالة المفعّلة: معاملة قراءة واحدة، بلا قفل صف، وبفحص تفويض أخير قبل الرد. */
export class InvoicePdfStatusReads implements InvoicePdfStatusReader {
  private readonly access: InvoicePdfAccess;

  constructor(
    private readonly deps: {
      readonly db: Database;
      readonly access: InvoicePdfAccessReader;
      readonly patients: BillingPatientReader;
      readonly patientRevision: PdfPatientRevision;
      readonly headerRevisions: PdfHeaderRevisions;
      readonly state: InvoicePdfStateReader;
      readonly rendererRevision: string;
      readonly clock: Clock;
    },
  ) {
    this.access = new InvoicePdfAccess(deps);
  }

  async status(actor: BillingActor, invoiceId: string): Promise<InvoicePdfStatus> {
    return this.deps.db.withTenant(actor.clinicId, async (tx) => {
      const target = await this.access.authorize(tx, actor, invoiceId);
      const patient = await this.deps.patientRevision.read(tx, target.clinicId, target.patientId);
      const header = await this.deps.headerRevisions.peek(tx, target.clinicId, target.branchId);
      if (patient === null || header === null) throw new ApiError("not_found");
      const facts = await this.deps.state.read(tx, {
        clinicId: target.clinicId,
        invoiceId: target.invoiceId,
        version: target.version,
        revision: pdfRevision(this.deps.rendererRevision, {
          clinic: header.clinic,
          branch: header.branch,
          patient,
        }),
      });
      // The final decision sits after the state read, against the invoice authorize resolved: a
      // revocation, or a dropped branch, during that read wins over the answer.
      await this.access.recheck(tx, actor, target);
      const outcome = invoicePdfStatus(facts);
      if (outcome.status === "invalid_ready") throw new ApiError("pdf_render_failed");
      return outcome;
    });
  }
}

/**
 * الحالة العاطلة (M1): الإعداد الافتراضي لحد ما بوابات التفعيل تخلص. بتشغل الفحص العادي للفاتورة
 * على أعمدة موجودة قبل سجل المهام، وبعدين بترفض بعلامة 503؛ مابتقرا سجل ولا مراجعة عرض ولا مفتاح،
 * ومابتعدّ على الـ limiter ولا بتكتب سجل تدقيق.
 */
export class UnavailableInvoicePdfStatus implements InvoicePdfStatusReader {
  constructor(
    private readonly deps: {
      readonly db: Database;
      readonly access: InvoicePdfAccess;
    },
  ) {}

  async status(actor: BillingActor, invoiceId: string): Promise<never> {
    // Step 1 only: a database without the ledger (pre-0077) still answers this route.
    await this.deps.db.withTenant(actor.clinicId, (tx) =>
      this.deps.access.authorize(tx, actor, invoiceId),
    );
    throw new ServiceUnavailableError({ code: PDF_UNAVAILABLE });
  }
}
