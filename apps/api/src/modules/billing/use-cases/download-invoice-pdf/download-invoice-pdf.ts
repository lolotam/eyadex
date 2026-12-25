import { systemUuidV7, type IdGenerator } from "@eyadex/ids";
import type { Database } from "@eyadex/db";
import type { FieldCipher } from "@eyadex/secrets";

import { financeAuditExists, writeFinanceAudit } from "../../../../shared/finance-audit.ts";
import { ApiError } from "../../../../shared/errors.ts";
import type { Clock } from "../../../tenancy/index.ts";
import type { BillingActor } from "../../domain/billing-actor.ts";
import {
  classifyDownloadFirstPass,
  DOWNLOAD_OBJECT_BUDGET_MS,
} from "../../domain/invoice-pdf-download.ts";
import type { BillingPatientReader } from "../../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../../ports/invoice-pdf-access.ts";
import type {
  InvoicePdfDownload,
  InvoicePdfDownloadRuntime,
  OpenedInvoicePdf,
} from "../../ports/invoice-pdf-download.ts";
import type { InvoicePdfDownloadState, PdfCandidate } from "../../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../../ports/pdf-display-revisions.ts";
import { InvoicePdfDecision, type PdfLook } from "./invoice-pdf-decision.ts";
import type { InvoicePdfReads } from "./invoice-pdf-reads.ts";
import { readInvoicePdf } from "./read-invoice-pdf.ts";

/** ما الـ use case محتاجه: القاعدة والمحوّلات والبيئة، والساعة والمولّد والقارئ المقعدود. */
export interface DownloadInvoicePdfDeps {
  readonly db: Database;
  readonly access: InvoicePdfAccessReader;
  readonly patients: BillingPatientReader;
  readonly patientRevision: PdfPatientRevision;
  readonly headerRevisions: PdfHeaderRevisions;
  readonly state: InvoicePdfDownloadState;
  readonly runtime: InvoicePdfDownloadRuntime;
  /** ساعة الاشتراك والتدقيق: المربوطة في التشغيل هي `CLOCK`، والاختبار ممكن يبدّلها. */
  readonly clock?: Clock | undefined;
  /** مولّد معرّف صف التدقيق؛ UUID v7 على ساعة النظام إلا لو البيئة أو الاختبار بدّله. */
  readonly ids?: IdGenerator | undefined;
  readonly cipher: Pick<FieldCipher, "openBytes">;
  readonly reads: InvoicePdfReads;
}

// One answer for every interruption — a caller that is gone, a process that is stopping, a read that
// ran out of budget — so neither a client nor a log learns which one ended the request.
const throwIfAborted = (signal: AbortSignal): void => {
  if (signal.aborted) throw new ApiError("pdf_render_failed");
};

/**
 * تسليم PDF الفاتورة الحالي من السجل (ADR-0044): قرار أول من غير قفل، قراءة واحدة للكائن المشفّر
 * والتحقق منه، ومعاملة تانية مقفولة بتقرأ كل حاجة تاني وتسجل `invoice.pdf_opened` قبل ما البايتات
 * تخرج. مافيش رسم متزامن ولا مسار بديل؛ أي فشل كائن بيترجم بإعادة قراءة واحدة أو برفض نضيف.
 * الفئة عمرها ما بتمسك `tx`: كل مرحلة بمعاملة `withTenant` مستنية لحد الـ commit.
 */
export class DownloadInvoicePdf implements InvoicePdfDownload {
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly decision: InvoicePdfDecision;

  constructor(private readonly deps: DownloadInvoicePdfDeps) {
    const clock = deps.clock ?? deps.runtime.clock;
    // Time is always injected: the bound default is the app's CLOCK, a test supplies its own.
    if (clock === undefined) throw new TypeError("DownloadInvoicePdf needs a clock");
    this.clock = clock;
    this.ids = deps.ids ?? deps.runtime.ids ?? systemUuidV7();
    this.decision = new InvoicePdfDecision({
      access: deps.access,
      patients: deps.patients,
      patientRevision: deps.patientRevision,
      headerRevisions: deps.headerRevisions,
      state: deps.state,
      clock: this.clock,
    });
  }

  /**
   * المرحلة الأولى (§4)، ولو عدت: القفل، الإلغاء، المقعد، الكائن، المعاملة التانية، التدقيق.
   *
   * @param actor الفاعل
   * @param id الفاتورة
   * @param signal إلغاء الطلب والإيقاف
   * @returns الملف واسمه و`release()` للمقعد
   */
  async open(actor: BillingActor, id: string, signal: AbortSignal): Promise<OpenedInvoicePdf> {
    const look = await this.look(actor, id);
    const first = this.decision.firstPass(look);
    if (first.kind === "refuse") throw new ApiError(first.code);
    return await this.deliver(actor, id, first.candidate, signal);
  }

  /**
   * Nest بيناديها قبل ما يقفل pool القاعدة (`onApplicationShutdown`): القراءات الجديدة بتوقف،
   * والشغالة بتتلغي ويستنى شغلها وتنظيفها، فمافيش شغل بيتسيب لوحده ورا قاعدة مقفولة.
   */
  async onModuleDestroy(): Promise<void> {
    await this.reads.drain();
  }

  private get reads(): InvoicePdfReads {
    return this.deps.reads;
  }

  // One tenant transaction, awaited through its commit. The renderer revision is read afresh for every
  // pass: a caller of the port may define it as a getter that answers something else the next time.
  private look(actor: BillingActor, invoiceId: string): Promise<PdfLook> {
    const rendererRevision = this.deps.runtime.rendererRevision;
    return this.deps.db.withTenant(actor.clinicId, (tx) =>
      this.decision.look(tx, actor, invoiceId, rendererRevision),
    );
  }

  // After a ready first pass, in this order: the latch, the abort, the slot (ADR-0044 §12).
  private async deliver(
    actor: BillingActor,
    invoiceId: string,
    candidate: PdfCandidate,
    signal: AbortSignal,
  ): Promise<OpenedInvoicePdf> {
    if (this.reads.latched) throw new ApiError("pdf_render_failed");
    throwIfAborted(signal);
    const handle = this.reads.acquire();
    if (handle === null) throw new ApiError("pdf_busy");

    const stop = new AbortController();
    // The reader gets one signal for both: a caller that is gone, and a process that is stopping.
    const cancel = () => stop.abort();
    signal.addEventListener("abort", cancel);
    handle.signal.addEventListener("abort", cancel);
    let pdf: Buffer | undefined;
    let handedOff = false;
    try {
      const verified = await this.read(candidate, stop);
      if (verified === null) throw await this.reread(actor, invoiceId, candidate, signal);
      pdf = verified;
      const disposition = await this.commit(actor, invoiceId, candidate, verified, stop.signal);
      handedOff = true;
      // From here the caller owns the buffer and the slot, until the response finishes or closes.
      return { pdf: verified, disposition, release: handle.release };
    } finally {
      signal.removeEventListener("abort", cancel);
      handle.signal.removeEventListener("abort", cancel);
      if (!handedOff) {
        // Nothing of a refused document outlives the call, and the slot is freed only here, after the
        // object's cleanup and the tenant work of this call have settled.
        pdf?.fill(0);
        handle.release();
      }
    }
  }

  // One budget for the object read and its verification: started right before C1, cleared on every exit
  // once C1's own cleanup has finished, and never running over the database phases (ADR-0044 §5).
  private async read(candidate: PdfCandidate, stop: AbortController): Promise<Buffer | null> {
    const timer = setTimeout(() => stop.abort(), DOWNLOAD_OBJECT_BUDGET_MS);
    try {
      // Only the bundle's six fields reach the reader: no revision, no owner, no invoice number.
      return await readInvoicePdf(
        { objects: this.deps.runtime.objects, cipher: this.deps.cipher },
        {
          clinicId: candidate.clinicId,
          jobId: candidate.jobId,
          uploadId: candidate.uploadId,
          storageKey: candidate.storageKey,
          cipherKeyVersion: candidate.cipherKeyVersion,
          byteLength: candidate.byteLength,
        },
        stop.signal,
        // A spool the reader could not remove latches every later read off; C1 fires this at most once.
        { onCleanupFailure: () => this.reads.latchCleanupFailure() },
      );
    } catch {
      // C1 answers every failure with one unmarked error and has already discarded its bytes.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // §6, an object failure while the caller is still waiting: one plain reread of the same kind as the
  // first pass — no limiter, no slot, no object, no write — answered by what moved, never by the
  // first-pass meaning of a replacement. Its denial and its SQL failure propagate as they are. A caller
  // that is gone gets neither the reread nor a send.
  private async reread(
    actor: BillingActor,
    invoiceId: string,
    candidate: PdfCandidate,
    signal: AbortSignal,
  ): Promise<ApiError> {
    if (signal.aborted) return new ApiError("pdf_render_failed");
    const again = await this.look(actor, invoiceId);
    return new ApiError(this.decision.failure(candidate, again));
  }

  // The second transaction (§6, §7): every lock is held until the callback returns, the audit row is
  // written after the one cancellation check, and the bytes leave only after the commit.
  private async commit(
    actor: BillingActor,
    invoiceId: string,
    candidate: PdfCandidate,
    pdf: Buffer,
    signal: AbortSignal,
  ): Promise<string> {
    let insertedId: string | undefined;
    try {
      // Inside the try: a generator that throws is then a failed commit like any other, with the bytes
      // zeroed and the same sanitized answer, not a raw error past the cleanup.
      const auditId = this.ids.newId();
      const locked = await this.deps.db.withTenant(actor.clinicId, async (tx) => {
        const delivery = await this.decision.lock(
          tx,
          actor,
          candidate,
          this.deps.runtime.rendererRevision,
        );
        // Immediately before the insert, and nowhere later in here: the insert cannot wait on a row lock.
        throwIfAborted(signal);
        await writeFinanceAudit(tx, {
          clinicId: actor.clinicId,
          id: auditId,
          actorUserId: actor.userId,
          action: "invoice.pdf_opened",
          entityType: "invoice",
          entityId: invoiceId,
          branchId: delivery.branchId,
          before: null,
          after: null,
          createdAt: this.clock.now(),
        });
        insertedId = auditId;
        return delivery;
      });
      // Still connected: a disconnect after this point may leave one row without a receipt.
      throwIfAborted(signal);
      return locked.disposition;
    } catch (error) {
      pdf.fill(0);
      if (error instanceof ApiError) throw error;
      // Once the body finished, the commit's fate is unknown: the row is asked, never assumed rolled back.
      if (insertedId !== undefined) await this.reconcile(actor.clinicId, insertedId);
      throw new ApiError("unknown");
    }
  }

  // The one awaited, read-only check by the generated id, under tenant isolation. Its answer changes
  // nothing — the reply is the same sanitized 500 — and neither it nor the id is ever logged.
  private async reconcile(clinicId: string, auditId: string): Promise<void> {
    try {
      await this.deps.db.withTenant(clinicId, (tx) => financeAuditExists(tx, clinicId, auditId));
    } catch {
      // A check that fails leaves the state unknown, and the reply is the same 500 either way.
    }
  }
}
