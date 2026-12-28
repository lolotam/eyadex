import type { Tx } from "@eyadex/db";

import { ApiError } from "../../../shared/errors.ts";
import type { Clock } from "../../tenancy/index.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import {
  decideInvoicePdfAccess,
  type InvoicePdfAccessDecision,
} from "../domain/invoice-pdf-access.ts";
import { reachesBranch } from "../domain/invoice-reach.ts";
import { readInvoiceHead } from "../persistence/pg-invoice-changes.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import { invoiceVisible } from "./invoice-visible.ts";

/** الفاتورة بعد التفويض: مراجعها وفرعها وإصدارها ورقمها، زي ما اتقرا من غير قفل. */
export interface InvoicePdfTarget {
  readonly clinicId: string;
  readonly invoiceId: string;
  readonly patientId: string;
  readonly branchId: string;
  readonly status: string;
  readonly version: number;
  /** `invoices.number`: اسم ملف الـ PDF المسلَّم، من نفس قراءة الرأس ومش قراءة تانية. */
  readonly number: string;
}

/**
 * حقيقة ملكية فاتورة المعاملة دي فوّضتها خلاص: مراجعها وفرعها. إعادة الفحص بتقارن بيهم، ومابتقراش صف
 * الفاتورة تاني.
 */
export interface InvoicePdfVisibility {
  readonly patientId: string;
  readonly branchId: string;
}

/** جانب السماح في قرار التفويض: الفاعل زي ما هو دلوقتي، والنطاق اللي اتقرا دلوقتي. */
type InvoicePdfGrant = Extract<InvoicePdfAccessDecision, { readonly actor: BillingActor }>;

/**
 * ترتيب التفويض المشترك لكل مسارات PDF الفاتورة (خطوة 1 وخطوة 5 من خطة P5): كل قراءة جديدة جوه
 * معاملة العيادة، ومن غير أي قفل صف. المُنادي هو اللي بيمسك الـ `withTenant`.
 */
export class InvoicePdfAccess {
  constructor(
    private readonly deps: {
      readonly access: InvoicePdfAccessReader;
      readonly patients: BillingPatientReader;
      readonly clock: Clock;
    },
  ) {}

  /**
   * الخطوة 1 من الخطة: الفحص الكامل بالترتيب، وبيخلص برأس الفاتورة من غير قفل. على نطاق `own` بس،
   * الوصول بيتقرا مرة تانية بعد ما علاقة المراجع تتقرا، والقرار التاني هو اللي بيتعدّي: رفضه بيرمي
   * بكوده، ونطاقه لو بقى فروع لازم يكون فيه فرع الفاتورة.
   *
   * @param tx معاملة العيادة
   * @param actor الفاعل
   * @param invoiceId الفاتورة
   * @returns هدف الفاتورة، أو بيرمي `ApiError` بكود أول سبب
   */
  async authorize(tx: Tx, actor: BillingActor, invoiceId: string): Promise<InvoicePdfTarget> {
    const first = await this.decide(tx, actor);
    const head = await readInvoiceHead(tx, actor.clinicId, invoiceId);
    if (head === null) throw new ApiError("not_found");
    if (!(await invoiceVisible(tx, this.deps.patients, first.actor, first.reach, head)))
      throw new ApiError("not_found");
    if ("own" in first.reach) await this.readOwnAgain(tx, actor, head.branchId);
    return {
      clinicId: actor.clinicId,
      invoiceId,
      patientId: head.patientId,
      branchId: head.branchId,
      status: head.status,
      version: head.version,
      number: head.number,
    };
  }

  /**
   * الخطوة 5 من الخطة: قرار كامل على فاتورة المعاملة دي فوّضتها. ستة فحوصات التفويض مرة تانية بنفس
   * الكودات، وبعدين الفاتورة ضد النطاق اللي اتقرا دلوقتي، وبعدين صف `own`. مابتقرا صف الفاتورة.
   *
   * @param tx معاملة العيادة
   * @param actor الفاعل
   * @param invoice مراجع الفاتورة وفرعها، زي ما `authorize` رجّعهم
   * @returns مفيش قيمة؛ بترجع لما القرار يعدّي
   */
  async recheck(tx: Tx, actor: BillingActor, invoice: InvoicePdfVisibility): Promise<void> {
    const first = await this.decide(tx, actor);
    if (!(await invoiceVisible(tx, this.deps.patients, first.actor, first.reach, invoice)))
      throw new ApiError("not_found");
    if ("own" in first.reach) await this.readOwnAgain(tx, actor, invoice.branchId);
  }

  // The `own` row of the denial table, shared by the first decision and the recheck: the access is read
  // once more after the patient relationship was read, and the second answer is the one that counts. A
  // role revoked in between fails that read with its own code; a role narrowed to branches must still
  // hold the invoice's branch, which is a comparison and no read (ADR-0044 §8).
  private async readOwnAgain(tx: Tx, actor: BillingActor, branchId: string): Promise<void> {
    const second = await this.decide(tx, actor);
    if ("own" in second.reach) return;
    if (!reachesBranch(second.reach, branchId)) throw new ApiError("not_found");
  }

  // Every check reads fresh: the guard's cached context never grants a PDF decision.
  private async decide(tx: Tx, actor: BillingActor): Promise<InvoicePdfGrant> {
    const access = await this.deps.access.read(tx, actor.clinicId, actor.userId);
    const decision = decideInvoicePdfAccess(actor, access, this.deps.clock.now());
    if ("refusal" in decision) throw new ApiError(decision.refusal);
    return decision;
  }
}
