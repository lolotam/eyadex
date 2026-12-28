import { NUMBER } from "@eyadex/contracts/finance-audit-shapes";
import type { Tx } from "@eyadex/db";

import { ApiError } from "../../../../shared/errors.ts";
import type { Clock } from "../../../tenancy/index.ts";
import type { BillingActor } from "../../domain/billing-actor.ts";
import {
  classifyDownloadFirstPass,
  classifyFailureReread,
  type FailureRereadVerdict,
  judgePdfBundle,
} from "../../domain/invoice-pdf-download.ts";
import { pdfRevision } from "../../domain/pdf-revision.ts";
import type { BillingPatientReader } from "../../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../../ports/invoice-pdf-access.ts";
import type {
  InvoicePdfDownloadState,
  PdfBundle,
  PdfCandidate,
  PdfGeneration,
  PdfStateFacts,
} from "../../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../../ports/pdf-display-revisions.ts";
import { shareInvoice, type InvoiceHead } from "../../persistence/pg-invoice-changes.ts";
import { InvoicePdfAccess, type InvoicePdfTarget } from "../invoice-pdf-access.ts";

/** نظرة واحدة مأذونة على الجيل، بلا قفل: القرار الأول وإعادة القراءة بعد فشل الكائن بيرجعوها. */
export interface PdfLook {
  readonly target: InvoicePdfTarget;
  readonly generation: PdfGeneration;
  readonly facts: PdfStateFacts;
  readonly bundle: PdfBundle | null;
}

/** المعاملة التانية لما كل حاجة تتطابق: اسم الملف المبني وفرع الفاتورة المقفول، جاهزين للتدقيق. */
export interface LockedPdfDelivery {
  readonly disposition: string;
  readonly branchId: string;
}

/** مصادر العرض المقفولة: رأس الفاتورة والمراجعة المبنية من العدادات المقفولة. */
interface LockedSources {
  readonly head: InvoiceHead;
  readonly revision: string;
}

/**
 * قرارات مسار التسليم جوه معاملة العيادة (ADR-0044 §4 و§6): النظرة العادية، والمعاملة المقفولة،
 * وتفسير إعادة القراءة. الفئة دي ماتمسكش `withTenant` ولا بتقفل حاجة في المرحلة الأولى؛ المُنادي
 * هو اللي بيمسك المعاملة، والفئة بتشتغل جوه `tx`.
 */
export class InvoicePdfDecision {
  private readonly access: InvoicePdfAccess;

  constructor(
    private readonly deps: {
      readonly access: InvoicePdfAccessReader;
      readonly patients: BillingPatientReader;
      readonly patientRevision: PdfPatientRevision;
      readonly headerRevisions: PdfHeaderRevisions;
      readonly state: InvoicePdfDownloadState;
      readonly clock: Clock;
    },
  ) {
    this.access = new InvoicePdfAccess(deps);
  }

  /**
   * القرار الأول (§4): تفويض كامل من غير قفل، ثم مراجعات العرض، ثم حالة الجيل وحزمته، ثم فحص
   * التفويض مرة تانية بعد القراءة. أي رفض بيرمي `ApiError` بكوده.
   *
   * @param tx معاملة العيادة
   * @param actor الفاعل
   * @param invoiceId الفاتورة
   * @param rendererRevision مراجعة الراسم الموثوقة، مقروءة للمرحلة دي
   * @returns الفاتورة والجيل وحقول الحالة والحزمة
   */
  async look(
    tx: Tx,
    actor: BillingActor,
    invoiceId: string,
    rendererRevision: string,
  ): Promise<PdfLook> {
    const target = await this.access.authorize(tx, actor, invoiceId);
    const patient = await this.deps.patientRevision.read(tx, target.clinicId, target.patientId);
    const header = await this.deps.headerRevisions.peek(tx, target.clinicId, target.branchId);
    if (patient === null || header === null) throw new ApiError("not_found");
    const generation: PdfGeneration = {
      clinicId: target.clinicId,
      invoiceId: target.invoiceId,
      version: target.version,
      revision: pdfRevision(rendererRevision, {
        clinic: header.clinic,
        branch: header.branch,
        patient,
      }),
    };
    const { facts, bundle } = await this.deps.state.readBundle(tx, generation);
    // The decision sits after the state read, so a revocation during that read wins over the answer.
    await this.access.recheck(tx, actor, target);
    return { target, generation, facts, bundle };
  }

  /**
   * بيرشّد النظرة لأول قرار: مرشّح بيتحتفظ بيه، أو كود رفض.
   *
   * @param look النظرة المقروءة
   * @returns نتيجة القرار الأول
   */
  firstPass(look: PdfLook) {
    const { target, generation, facts, bundle } = look;
    return classifyDownloadFirstPass(facts, bundle, {
      ...generation,
      patientId: target.patientId,
      branchId: target.branchId,
      number: target.number,
      status: target.status,
    });
  }

  /**
   * بيرشّد النظرة اللي بعد فشل الكائن ضد المرشّح الأصلي: تعارض الإصدار، أو «اطلب نسخة»، أو فشل
   * الرسم. مافيش جواب بيوصف حالة شغل بديل.
   *
   * @param candidate المرشّح الأصلي
   * @param look ما اتقرا تاني
   * @returns كود الجواب
   */
  failure(candidate: PdfCandidate, look: PdfLook): FailureRereadVerdict {
    return classifyFailureReread(candidate, look);
  }

  /**
   * المعاملة التانية (§6): تفويض تاني قبل أي قفل، ثم قفل المصادر بالترتيب، ثم قفل الحزمة الأصلية،
   * ثم قراءة الحالة تاني في جملة لوحدها والمقارنة بالمرشّح، ثم فحص التفويض الأخير و`stillLive`.
   * أي رفض مش هو إنكار وصول بيمشي على فحص التفويض الأخير الأول، فالإنكار بيفوز. القفل كله بيفضل
   * لحد ما المُنادي يخلص.
   *
   * @param tx معاملة العيادة
   * @param actor الفاعل
   * @param candidate المرشّح الأصلي اللي القرار الأول احتفظ بيه
   * @param rendererRevision مراجعة الراسم الموثوقة، مقروءة للمرحلة دي
   * @returns اسم الملف وفرع الفاتورة المقفول
   */
  async lock(
    tx: Tx,
    actor: BillingActor,
    candidate: PdfCandidate,
    rendererRevision: string,
  ): Promise<LockedPdfDelivery> {
    // 1. Authorize again, before any lock. A denial here reads no ledger row.
    const target = await this.access.authorize(tx, actor, candidate.invoiceId);
    const refuse = async (error: ApiError): Promise<never> => {
      // A refusal that is not itself an access denial still answers to the last access decision, so a
      // revocation during the wait wins over it.
      await this.access.recheck(tx, actor, target);
      throw error;
    };

    // 2. Source locks, then the comparison. A mismatch is provisional until the refusal above.
    const sources = await this.lockSources(tx, candidate, target, rendererRevision);
    if (sources === null) return await refuse(new ApiError("not_found"));
    const { head, revision } = sources;
    if (head.version !== candidate.version || head.status !== candidate.status) {
      return await refuse(new ApiError("version_conflict"));
    }
    if (revision !== candidate.revision) return await refuse(new ApiError("pdf_request_required"));
    if (head.number !== candidate.number) return await refuse(new ApiError("pdf_render_failed"));

    // 3. The original bundle's three rows, in order; a missing row is the original bundle gone.
    if (!(await this.deps.state.lockBundle(tx, candidate))) {
      return await refuse(new ApiError("pdf_request_required"));
    }

    // 4. The same read again, its own statement, judged against the candidate alone.
    const again = await this.deps.state.readBundle(tx, candidate);
    const verdict = judgePdfBundle(
      candidate,
      {
        version: head.version,
        status: head.status,
        revision,
        patientId: head.patientId,
        branchId: head.branchId,
        number: head.number,
        bundle: again.bundle,
      },
      again.facts,
      again.bundle,
    );
    if (verdict !== "match") return await refuse(new ApiError(verdict));
    // The number names the file: anything but the invoice-number shape is refused, never put in a header.
    if (!NUMBER.test(candidate.number)) return await refuse(new ApiError("pdf_render_failed"));
    const disposition = `inline; filename="${candidate.number}.pdf"`;

    // 5. After the last possible wait: the access decision first, then liveness on a fresh clock.
    await this.access.recheck(tx, actor, candidate);
    if (!(await this.deps.state.stillLive(tx, candidate))) {
      throw new ApiError("pdf_request_required");
    }
    return { disposition, branchId: head.branchId };
  }

  // Step 2 of the locked pass: patient, invoice, branch, clinic, `FOR SHARE` each, in the order every
  // writer takes them (ADR-0027), so a concurrent edit or a void finishes first. The owner is compared
  // to what was authorized and to the candidate after the invoice lock. `null` means a source is gone
  // or the invoice now belongs to another patient or branch.
  private async lockSources(
    tx: Tx,
    candidate: PdfCandidate,
    target: InvoicePdfTarget,
    rendererRevision: string,
  ): Promise<LockedSources | null> {
    const { clinicId, invoiceId, patientId, branchId } = candidate;
    if (target.patientId !== patientId || target.branchId !== branchId) return null;
    const patient = await this.deps.patientRevision.lockShared(tx, clinicId, patientId);
    const head = patient === null ? null : await shareInvoice(tx, clinicId, invoiceId);
    if (
      patient === null ||
      head === null ||
      head.patientId !== target.patientId ||
      head.branchId !== target.branchId ||
      head.patientId !== patientId ||
      head.branchId !== branchId
    ) {
      return null;
    }
    const header = await this.deps.headerRevisions.read(tx, clinicId, branchId);
    if (header === null) return null;
    const revision = pdfRevision(rendererRevision, {
      clinic: header.clinic,
      branch: header.branch,
      patient,
    });
    return { head, revision };
  }
}
