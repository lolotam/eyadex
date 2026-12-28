import type { Tx } from "@eyadex/db";
import type { IdGenerator } from "@eyadex/ids";
import { ApiError } from "../../../../shared/errors.ts";
import type { Clock } from "../../../tenancy/index.ts";
import type { BillingActor } from "../../domain/billing-actor.ts";
import { pdfRevision } from "../../domain/pdf-revision.ts";
import { lockInvoice } from "../../persistence/pg-invoice-changes.ts";
import { admitPdf, type PdfAdmission } from "../../persistence/pg-pdf-admission.ts";
import type { BillingPatientReader } from "../../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../../ports/invoice-pdf-access.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../../ports/pdf-display-revisions.ts";
import { InvoicePdfAccess, type InvoicePdfTarget } from "../invoice-pdf-access.ts";

/**
 * الجيل الحالي زي ما الأقفال شافته: إصدار الفاتورة بعد قفلها، وهوية الرسم من المراجعات اللي اتقرت
 * تحت نفس الأقفال. معرّف العيادة والفاتورة مش هنا: اللي بينادي عارفهم.
 */
export interface PdfSourceGeneration {
  readonly version: number;
  readonly revision: string;
}

/** نتيجة الجزء المقفول لطالب الـ PDF: الجيل اللي اتحدد تحت القفل، وقَبول `admitPdf` عليه. */
export interface PdfSourceAdmission {
  readonly generation: PdfSourceGeneration;
  readonly admission: PdfAdmission;
}

/**
 * بوابة القبول لمسار طلب PDF الفاتورة (ADR-0044 §5): التفويض الكامل في `request`، والجزء المقفول
 * من الطلب مكتوب مرة واحدة وبترتيب واحد. مش متسجّلة في `BillingModule` ولا متصدّرة منه؛
 * `SubmitInvoicePdf` بيركّبها جوه معاملته.
 */
export class RequestInvoicePdf {
  private readonly access: InvoicePdfAccess;

  constructor(
    private readonly deps: {
      access: InvoicePdfAccessReader;
      patients: BillingPatientReader;
      patientRevision: PdfPatientRevision;
      headerRevisions: PdfHeaderRevisions;
      rendererRevision: string;
      clock: Clock;
      ids: IdGenerator;
    },
  ) {
    this.access = new InvoicePdfAccess(deps);
  }

  /**
   * الطريق الأصلي: التفويض الكامل (خطوة 1)، وبعده الجزء المقفول والقبول. المُنادي هو اللي بيمسك
   * `withTenant`، ولازم يكون لسه ماخدش أي قفل بييجي بعدهم في ترتيب الأقفال.
   *
   * @param tx معاملة العيادة الموثوقة
   * @param actor الفاعل
   * @param invoiceId الفاتورة
   * @returns نتيجة القبول: شغل جديد، أو الشغل الحالي بيتعاد استخدامه، أو `saturated`
   * @throws `ApiError` بأول سبب رفض
   */
  async request(tx: Tx, actor: BillingActor, invoiceId: string): Promise<PdfAdmission> {
    const target = await this.access.authorize(tx, actor, invoiceId);
    return (await this.admit(tx, target)).admission;
  }

  /**
   * الجيل الحالي وقَبوله، لطالب فوّض الفاتورة وحجز مفتاح قصده قبل كده في نفس المعاملة. `saturated`
   * بيرجع زي ما هو: اللي بينادي هو اللي بيرمي `pdf_busy` جوه معاملته، عشان المفتاح وأي استبدال مؤقت
   * يرجعوا مع الـ rollback.
   *
   * @param tx معاملة العيادة الموثوقة
   * @param target الفاتورة زي ما `InvoicePdfAccess.authorize` رجّعتها في نفس المعاملة
   * @returns الجيل اللي اتحدد تحت القفل، ونتيجة `admitPdf`
   * @throws `ApiError` بـ `not_found` لو مصدر من المصادر غايب أو اتغير تحت القفل
   */
  async admit(tx: Tx, target: InvoicePdfTarget): Promise<PdfSourceAdmission> {
    const generation = await this.lockSources(tx, target);
    const admission = await admitPdf(tx, {
      clinicId: target.clinicId,
      invoiceId: target.invoiceId,
      ...generation,
      jobId: this.deps.ids.newId(),
    });
    return { generation, admission };
  }

  /**
   * الجيل الحالي بس، من غير أي قبول: لمسار المفتاح المتكرر، اللي بيردّ بالحالة الحاضرة ومابيبدأش
   * شغل جديد أبدًا. بياخد نفس الأقفال الأربعة بنفس الترتيب، عشان الحالة تتقرا على مصادر ماتغيرتش
   * أثناء قراءتها.
   *
   * @param tx معاملة العيادة الموثوقة
   * @param target الفاتورة زي ما `InvoicePdfAccess.authorize` رجّعتها في نفس المعاملة
   * @returns إصدار الفاتورة تحت القفل وهوية الرسم
   * @throws `ApiError` بـ `not_found` لو مصدر من المصادر غايب أو اتغير تحت القفل
   */
  async lockedGeneration(tx: Tx, target: InvoicePdfTarget): Promise<PdfSourceGeneration> {
    return this.lockSources(tx, target);
  }

  // The only place these four locks are taken, always in this order (contract B §6, ADR-0027): the
  // patient row, the patient revision, the invoice row, then the branch and the clinic through the
  // header reader. The locked invoice is compared with the head step 1 read without a lock, so an
  // owner that differs is an unknown invoice. The header read locks FOR SHARE, so no display change
  // commits between the revisions it answers and the admission built from them.
  private async lockSources(tx: Tx, target: InvoicePdfTarget): Promise<PdfSourceGeneration> {
    const { clinicId, invoiceId, patientId } = target;
    if (!(await this.deps.patients.lockForInvoice(tx, clinicId, patientId)))
      throw new ApiError("not_found");
    const patient = await this.deps.patientRevision.read(tx, clinicId, patientId);
    const invoice = await lockInvoice(tx, clinicId, invoiceId);
    if (!invoice || invoice.patientId !== target.patientId || invoice.branchId !== target.branchId)
      throw new ApiError("not_found");
    const header = await this.deps.headerRevisions.read(tx, clinicId, invoice.branchId);
    if (!header || !patient) throw new ApiError("not_found");
    return {
      version: invoice.version,
      revision: pdfRevision(this.deps.rendererRevision, { ...header, patient }),
    };
  }
}
