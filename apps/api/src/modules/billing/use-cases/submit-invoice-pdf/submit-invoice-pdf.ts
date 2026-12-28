import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import type { Database, Tx } from "@eyadex/db";
import type { IdGenerator } from "@eyadex/ids";

import {
  claimClinicIdempotencyKey,
  completeClinicIdempotencyKey,
  type ClinicIdempotencyKey,
} from "../../../../shared/clinic-idempotency.ts";
import { ApiError, ServiceUnavailableError } from "../../../../shared/errors.ts";
import { requestHash } from "../../../../shared/idempotency.ts";
import type { Clock } from "../../../tenancy/index.ts";
import type { BillingActor } from "../../domain/billing-actor.ts";
import { invoicePdfStatus } from "../../domain/invoice-pdf-state.ts";
import type { BillingPatientReader } from "../../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../../ports/invoice-pdf-access.ts";
import type { InvoicePdfRequest, InvoicePdfSubmission } from "../../ports/invoice-pdf-request.ts";
import type { InvoicePdfStateReader } from "../../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../../ports/pdf-display-revisions.ts";
import { PDF_UNAVAILABLE } from "../../rendering/pdf-unavailable.ts";
import { InvoicePdfAccess, type InvoicePdfTarget } from "../invoice-pdf-access.ts";
import {
  RequestInvoicePdf,
  type PdfSourceGeneration,
} from "../request-invoice-pdf/request-invoice-pdf.ts";

/**
 * الحالة العاطلة لمسار الطلب (M1): الإعداد الافتراضي لحد ما بوابات التفعيل خلاص. بتشغل الفحص
 * العادي للفاتورة على أعمدة موجودة قبل سجل المهام، وبعدين بترفض بعلامة 503؛ ماتلمسش مفتاح قصد
 * ولا سجل ولا limiter ولا سجل تدقيق.
 */
export class UnavailableInvoicePdfRequest implements InvoicePdfRequest {
  constructor(
    private readonly deps: {
      readonly db: Database;
      readonly access: InvoicePdfAccess;
    },
  ) {}

  async submit(actor: BillingActor, invoiceId: string, _idempotencyKey: string): Promise<never> {
    // Step 1 only: a database without the ledger (pre-0077) still answers this route.
    await this.deps.db.withTenant(actor.clinicId, (tx) =>
      this.deps.access.authorize(tx, actor, invoiceId),
    );
    throw new ServiceUnavailableError({ code: PDF_UNAVAILABLE });
  }
}

/**
 * الرد المخزّن لمفتاح في النطاق ده لازم يكون `{ invoiceId }` (معرّف الفاتورة بس، ADR-0044 §5) لنفس
 * الفاتورة اللي المفتاح بيطلبها دلوقتي. أي حاجة تانية ماتكتبهاش المسارة دي، فمش بيتعاد ليها الرد:
 * بيترفض بـ `idempotency_conflict`.
 */
const namesInvoice = (stored: unknown, invoiceId: string): boolean => {
  if (typeof stored !== "object" || stored === null) return false;
  const storedId = (stored as { readonly invoiceId?: unknown }).invoiceId;
  return typeof storedId === "string" && storedId === invoiceId;
};

/**
 * طلب تجهيز الـ PDF الحالي لفاتورة في معاملة عيادة واحدة قصيرة (عقد PR B §5): التفويض الأول، فحجز
 * المفتاح، فالقبول تحت أقفال المصادر لمفتاح جديد، وقراءة الحالة الحاضرة للمفتاح المتكرر. أي رفض
 * بيرجّع المعاملة كلها: مفيش مفتاح ولا قبول.
 */
export class SubmitInvoicePdf implements InvoicePdfRequest {
  private readonly access: InvoicePdfAccess;
  private readonly admission: RequestInvoicePdf;

  constructor(
    private readonly deps: {
      readonly db: Database;
      readonly clock: Clock;
      readonly rendererRevision: string;
      readonly access: InvoicePdfAccessReader;
      readonly patients: BillingPatientReader;
      readonly patientRevision: PdfPatientRevision;
      readonly headerRevisions: PdfHeaderRevisions;
      readonly state: InvoicePdfStateReader;
      readonly ids: IdGenerator;
    },
  ) {
    // Both helpers read the same adapters, so the transaction never decides on two different sources.
    this.access = new InvoicePdfAccess(deps);
    this.admission = new RequestInvoicePdf(deps);
  }

  /**
   * معاملة العيادة الواحدة بتاعة الطلب. أي رفض بيرمي من جوه المعاملة، والـ rollback بيشيل المفتاح
   * والقبول مع بعض.
   *
   * @param actor الفاعل زي ما الـ guard حلّه
   * @param invoiceId الفاتورة، معرّف صغير موحّد
   * @param idempotencyKey مفتاح القصد من العميل، بعد التحقق من شكله
   * @returns الحالة الحاضرة للجيل الحالي
   * @throws `ApiError` بأول سبب رفض، أو `pdf_busy` لو السعة خلصانة، أو `pdf_render_failed` لجاهزية
   *   غير متسقة
   */
  async submit(
    actor: BillingActor,
    invoiceId: string,
    idempotencyKey: string,
  ): Promise<InvoicePdfSubmission> {
    return this.deps.db.withTenant(actor.clinicId, async (tx) => {
      // Step 1 wins over anything about the key: an invisible or foreign target never reveals that a
      // key was used.
      const target = await this.access.authorize(tx, actor, invoiceId);
      const claim: ClinicIdempotencyKey = {
        clinicId: actor.clinicId,
        scope: `invoice:pdf:${actor.userId}`,
        key: idempotencyKey,
        hash: requestHash({ invoiceId }),
      };
      const claimed = await claimClinicIdempotencyKey<unknown>(
        tx,
        claim,
        this.deps.ids.newId(),
        this.deps.clock.now(),
      );
      // The same key behind another invoice. The target was authorized first, so this is answered only
      // for an invoice the caller may see — still so after the claim's wait.
      if (claimed.kind === "conflict") {
        await this.access.recheck(tx, actor, target);
        throw new ApiError("idempotency_conflict");
      }
      if (claimed.kind === "replay")
        return this.replay(tx, actor, target, invoiceId, claimed.response);
      return this.admitNew(tx, actor, invoiceId, target, claim);
    });
  }

  // Every refusal below follows a wait, so it is thrown only after the access is read once more: an
  // access lost during that wait answers its own 401, 403 or 404 (contract B, amendment 2).
  // A new key: the admission decides between pending and the projection of work already current.
  private async admitNew(
    tx: Tx,
    actor: BillingActor,
    invoiceId: string,
    target: InvoicePdfTarget,
    claim: ClinicIdempotencyKey,
  ): Promise<InvoicePdfSubmission> {
    const { generation, admission } = await this.admission.admit(tx, target);
    // Raised inside the transaction on purpose: the rollback removes the key row and any tentative
    // supersession. No other failure is mapped to this code.
    if (admission.status === "saturated") {
      await this.access.recheck(tx, actor, target);
      throw new ApiError("pdf_busy");
    }
    // Existing work is projected from the ledger, not taken from the admission's word: a job that
    // ended between the admission check and this read answers its present state, never a second
    // admission.
    const status: InvoicePdfStatus =
      admission.status === "existing"
        ? await this.project(tx, actor, target, invoiceId, generation)
        : { status: "pending" };
    // The key keeps the invoice id only, never a status: a replay answers the present one.
    await completeClinicIdempotencyKey(tx, claim, { invoiceId });
    // Step 5 after the admission and the key write, so the last access and clock check follows every
    // lock wait. The pair is the one the admission compared under lock.
    await this.access.recheck(tx, actor, target);
    return status;
  }

  // A replay: no admission, even after expiry, failure or a change of the invoice. The present status
  // is read under the same source locks and nothing is written.
  private async replay(
    tx: Tx,
    actor: BillingActor,
    target: InvoicePdfTarget,
    invoiceId: string,
    stored: unknown,
  ): Promise<InvoicePdfSubmission> {
    if (!namesInvoice(stored, invoiceId)) {
      await this.access.recheck(tx, actor, target);
      throw new ApiError("idempotency_conflict");
    }
    const generation = await this.admission.lockedGeneration(tx, target);
    const status = await this.project(tx, actor, target, invoiceId, generation);
    await this.access.recheck(tx, actor, target);
    return status;
  }

  // The present status of one generation: one statement, no lock (contract B §7). A ready job whose
  // evidence is inconsistent is a refusal on a new key and on a replay alike, and the source locks
  // precede it.
  private async project(
    tx: Tx,
    actor: BillingActor,
    target: InvoicePdfTarget,
    invoiceId: string,
    generation: PdfSourceGeneration,
  ): Promise<InvoicePdfStatus> {
    const outcome = invoicePdfStatus(
      await this.deps.state.read(tx, { clinicId: actor.clinicId, invoiceId, ...generation }),
    );
    if (outcome.status === "invalid_ready") {
      await this.access.recheck(tx, actor, target);
      throw new ApiError("pdf_render_failed");
    }
    return outcome;
  }
}
